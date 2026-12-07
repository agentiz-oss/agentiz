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

  it('does not hold back jobs without a pinned directory', async () => {
    const worker = await makeWorker('w', { maxConcurrentJobs: 3 });
    const { job: a } = await makeRunAndJob();
    const { job: b } = await makeRunAndJob();
    expect((await claim(worker)).job?.id).toBe(a.id);
    expect((await claim(worker)).job?.id).toBe(b.id);
  });
});
