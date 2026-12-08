import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nodeknit/app-adminizer', () => ({
  AdminizerField: (): PropertyDecorator => (_target: object, _key: string | symbol): void => {},
  AdminizerModel: (): ClassDecorator => (_target: Function): void => {},
  AbstractNotificationService: class {},
}));
import { Sequelize } from 'sequelize-typescript';
import * as agentizModels from '../models';
import { AgentProject } from '../models/AgentProject';
import { AgentRun } from '../models/AgentRun';
import { AgentRunLog } from '../models/AgentRunLog';
import { AgentTask } from '../models/AgentTask';
import { AgentWorker } from '../models/AgentWorker';
import { AgentWorkerJobBuilder } from './AgentPipelineService';
import { workspaceKeyFor, workspaceRootWarning } from '../lib/workspaceRoots';

/**
 * "Does this break yesterday's pipelines" for managed workspaces (AGENTS.md rule on extending a
 * spec/snapshot). A spec naming a directory by bare `path` on a worker with no roots declared — the
 * only shape that existed before — must still queue, with the snapshot's workspace carrying exactly
 * the keys it carried before; the only additions are a `workspaceKey` column the worker never sees
 * and one warning line in the run log.
 */
describe('managed workspaces: pipelines written before roots existed', () => {
  let sequelize: Sequelize;
  let project: AgentProject;
  let task: AgentTask;

  const PRE_EXISTING_WORKSPACE_KEYS = [
    'createIfMissing', 'git', 'key', 'label', 'path', 'staleMarkerAllowed', 'stashDirty', 'workerId', 'workerName',
  ];

  beforeAll(async () => {
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false, models: Object.values(agentizModels) as any[] });
  });

  beforeEach(async () => {
    await sequelize.sync({ force: true });
    project = await AgentProject.create({ name: 'SMM', slug: 'smm', ownerId: 1 } as any);
    task = await AgentTask.create({ projectId: project.id, externalId: 'local:1', title: 'Планёрка', status: 'queued', priority: 'normal' } as any);
  });

  afterAll(async () => sequelize.close());

  const runIn = (workerId: string, path: string) => AgentRun.create({
    projectId: project.id, taskId: task.id, status: 'pending', trigger: 'manual', currentStageIndex: 0,
    proposalId: null, workspaceRevision: null,
    pipelineSnapshot: { stages: [], finalAction: { type: 'none' }, source: { kind: 'worker_workspace', workspace: { workerId, path } } },
  } as any);

  it('queues a bare-path spec on a worker without roots, unchanged except for a warning', async () => {
    const worker = await AgentWorker.create({ name: 'worker-2', status: 'active' } as any);
    const run = await runIn(worker.id, '/prj/smm-agent-worker/director');

    const job = await AgentWorkerJobBuilder.enqueueRun(run);

    expect(job.status).toBe('queued');
    expect(job.requiredWorkerId).toBe(worker.id);
    expect(job.workspaceKey).toBe(workspaceKeyFor(worker.id, '/prj/smm-agent-worker/director'));
    expect(Object.keys(job.snapshot.workspace as object).sort()).toEqual(PRE_EXISTING_WORKSPACE_KEYS);
    const warnings = await AgentRunLog.findAll({ where: { runId: run.id, level: 'warn' } });
    expect(warnings.map((row) => row.message)).toEqual([workspaceRootWarning(worker, '/prj/smm-agent-worker/director')]);
  });

  it('says nothing once the directory lies inside a declared root', async () => {
    const worker = await AgentWorker.create({ name: 'worker-2', status: 'active', workspaceRoots: ['/prj/smm-agent-worker'] } as any);
    const run = await runIn(worker.id, '/prj/smm-agent-worker/director');

    await AgentWorkerJobBuilder.enqueueRun(run);

    expect(await AgentRunLog.count({ where: { runId: run.id, level: 'warn' } })).toBe(0);
  });

  it('gives a disposable-checkout job no workspace key, so nothing ever waits behind it', async () => {
    const run = await AgentRun.create({
      projectId: project.id, taskId: task.id, status: 'pending', trigger: 'manual', currentStageIndex: 0,
      proposalId: null, workspaceRevision: null, pipelineSnapshot: { stages: [], finalAction: { type: 'none' } },
    } as any);
    const job = await AgentWorkerJobBuilder.enqueueRun(run);
    expect(job.workspaceKey).toBeNull();
  });
});
