import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nodeknit/app-adminizer', () => ({
  AdminizerField: (): PropertyDecorator => (_target: object, _key: string | symbol): void => {},
  AdminizerModel: (): ClassDecorator => (_target: Function): void => {},
  // Pulled in through the dashboard-notification seam; a class body is all the import needs.
  AbstractNotificationService: class {},
}));
import { Sequelize } from 'sequelize-typescript';
import * as agentizModels from '../models';
import { AgentHarnessSubscription } from '../models/AgentHarnessSubscription';
import { AgentProject } from '../models/AgentProject';
import { AgentRun } from '../models/AgentRun';
import { AgentRunJob } from '../models/AgentRunJob';
import { AgentTask } from '../models/AgentTask';
import { AgentWorker } from '../models/AgentWorker';
import { AgentWorkerHarness } from '../models/AgentWorkerHarness';
import { registerHarnessLimitProvider, unregisterHarnessLimitProvider } from '../lib/harnessLimits';
import { AgentCapacityService } from './AgentCapacityService';
import { AgentJobClaimService } from './AgentJobClaimService';
import { AgentWorkerApiService } from './AgentWorkerApiService';
import { hashWorkerToken } from './AgentWorkerRegistryService';
import { AgentRunDeferService } from './AgentRunDeferService';

const CLAUDE_STAGE_AGENT = { kind: 'openhands-acp', config: { acpCommand: ['npx', '-y', '@agentclientprotocol/claude-agent-acp@0.66.0'] } };

describe('claim: one job per worker directory', () => {
  let sequelize: Sequelize;
  let project: AgentProject;
  let task: AgentTask;

  beforeAll(async () => {
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false, models: Object.values(agentizModels) as any[] });
  });

  beforeEach(async () => {
    await sequelize.sync({ force: true });
    AgentCapacityService.invalidateGateCache();
    project = await AgentProject.create({ name: 'Test', slug: 'test', ownerId: 1 } as any);
    task = await AgentTask.create({ projectId: project.id, externalId: 'local:1', title: 'Fix', status: 'queued', priority: 'normal' } as any);
  });

  afterAll(async () => sequelize.close());

  async function makeWorker(name: string, extra: Record<string, unknown> = {}): Promise<AgentWorker> {
    return AgentWorker.create({ name, kind: 'external', status: 'active', ...extra } as any);
  }

  async function makeRunAndJob(extra: Record<string, unknown> = {}): Promise<{ run: AgentRun; job: AgentRunJob }> {
    const run = await AgentRun.create({
      projectId: project.id, taskId: task.id, status: 'running', trigger: 'manual', currentStageIndex: 0,
      pipelineSnapshot: { stages: [], finalAction: { type: 'none' } },
    } as any);
    const job = await AgentRunJob.create({
      runId: run.id, projectId: project.id, jobKind: 'pipeline', status: 'queued',
      priority: 100, attempt: 0, availableAt: new Date(Date.now() - 1000),
      snapshot: { stages: [{ executionId: 'e1', agent: CLAUDE_STAGE_AGENT }], harnessKeys: ['claude'] },
      harnessKey: 'claude',
      ...extra,
    } as any);
    return { run, job };
  }

  const claim = (worker: AgentWorker) => AgentJobClaimService.claim(worker, { mode: 'local', lockMs: 60_000, pipelineOnly: true });

  it('keeps a second job for a busy worker directory queued until the first one finishes', async () => {
    const worker = await makeWorker('w', { maxConcurrentJobs: 3 });
    const ws = (path: string) => ({ snapshot: { stages: [{ executionId: 'e1', agent: CLAUDE_STAGE_AGENT }], harnessKeys: ['claude'], workspace: { workerId: worker.id, key: null as string | null, path } } });
    const { job: first } = await makeRunAndJob(ws('/w/director'));
    const { job: second } = await makeRunAndJob(ws('/w/director'));
    const { job: other } = await makeRunAndJob(ws('/w/web'));

    expect((await claim(worker)).job?.id).toBe(first.id);
    // `second` is older than `other` but its folder is taken: the free folder goes first.
    expect((await claim(worker)).job?.id).toBe(other.id);
    expect((await claim(worker)).job).toBeNull();
    await second.reload();
    expect(second.status).toBe('queued');

    await first.update({ status: 'succeeded' });
    expect((await claim(worker)).job?.id).toBe(second.id);
  });

  it('treats two spellings of one directory as the same directory', async () => {
    const worker = await makeWorker('w', { maxConcurrentJobs: 3 });
    const ws = (path: string) => ({ snapshot: { stages: [{ executionId: 'e1', agent: CLAUDE_STAGE_AGENT }], harnessKeys: ['claude'], workspace: { workerId: worker.id, key: null as string | null, path } } });
    const { job: first } = await makeRunAndJob(ws('/w/director'));
    await makeRunAndJob(ws('/w/./director/'));
    expect(first.workspaceKey).toBe(`${worker.id}:/w/director`);
    expect((await claim(worker)).job?.id).toBe(first.id);
    expect((await claim(worker)).job).toBeNull();
  });

  it('hands the push a finished run queued to the next slot at once — the handover the director failed on', async () => {
    // The server frees the directory the moment the run's result arrives; the push it queues must
    // be claimable immediately and not wait for anything on the worker's side.
    const worker = await makeWorker('w', { maxConcurrentJobs: 2 });
    const snapshot = { workspace: { workerId: worker.id, key: null as string | null, path: '/prj/smm-agent-worker/director' } };
    const { job: planning } = await makeRunAndJob({ snapshot: { ...snapshot, stages: [], harnessKeys: ['claude'] } });
    const lease = (w: AgentWorker) => AgentJobClaimService.claim(w, { mode: 'lease', lockMs: 60_000, leaseTokenHash: 'h', pipelineOnly: false });
    expect((await lease(worker)).job?.id).toBe(planning.id);
    const push = await AgentRunJob.create({
      runId: planning.runId, projectId: project.id, jobKind: 'workspace_commit_push', status: 'queued',
      priority: 50, attempt: 0, availableAt: new Date(Date.now() - 1000), requiredWorkerId: worker.id,
      snapshot: { ...snapshot, jobKind: 'workspace_commit_push' },
    } as any);
    expect((await lease(worker)).job).toBeNull();
    await planning.update({ status: 'succeeded' });
    expect((await lease(worker)).job?.id).toBe(push.id);
  });

  it('hands a push out while every slot is inside an agent run — the 15-minute push_failed on smm-agent', async () => {
    const worker = await makeWorker('w', { maxConcurrentJobs: 2 });
    const lease = (w: AgentWorker, lane?: 'delivery') => AgentJobClaimService.claim(w, {
      mode: 'lease', lockMs: 60_000, leaseTokenHash: 'h', pipelineOnly: false, deliveryOnly: lane === 'delivery',
    });
    const ws = (path: string) => ({ snapshot: { stages: [] as unknown[], harnessKeys: ['claude'], workspace: { workerId: worker.id, key: null as string | null, path } } });
    const { job: a } = await makeRunAndJob(ws('/w/ads'));
    const { job: b } = await makeRunAndJob(ws('/w/web'));
    const { job: waiting } = await makeRunAndJob(ws('/w/legal'));
    expect((await lease(worker)).job?.id).toBe(a.id);
    expect((await lease(worker)).job?.id).toBe(b.id);
    const push = await AgentRunJob.create({
      runId: a.runId, projectId: project.id, jobKind: 'workspace_commit_push', status: 'queued',
      priority: 50, attempt: 0, availableAt: new Date(Date.now() - 1000), requiredWorkerId: worker.id,
      snapshot: { jobKind: 'workspace_commit_push', workspace: { workerId: worker.id, key: null, path: '/w/director' } },
    } as any);

    // The delivery lane never takes an agent run, even with the slots' run still waiting.
    expect((await lease(worker, 'delivery')).job?.id).toBe(push.id);
    expect((await lease(worker, 'delivery')).job).toBeNull();
    // And a running push does not eat an agent slot: still two runs at most.
    expect((await lease(worker)).job).toBeNull();
    await a.update({ status: 'succeeded' });
    expect((await lease(worker)).job?.id).toBe(waiting.id);
  });

  it('does not hold back jobs without a pinned directory', async () => {
    const worker = await makeWorker('w', { maxConcurrentJobs: 3 });
    const { job: a } = await makeRunAndJob();
    const { job: b } = await makeRunAndJob();
    expect((await claim(worker)).job?.id).toBe(a.id);
    expect((await claim(worker)).job?.id).toBe(b.id);
  });
});
