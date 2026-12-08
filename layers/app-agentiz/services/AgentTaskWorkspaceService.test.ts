import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nodeknit/app-adminizer', () => ({
  AdminizerField: (): PropertyDecorator => (_target: object, _key: string | symbol): void => {},
  AdminizerModel: (): ClassDecorator => (_target: Function): void => {},
  AbstractNotificationService: class {},
}));
import { Sequelize } from 'sequelize-typescript';
import * as agentizModels from '../models';
import { AgentGitConnection } from '../models/AgentGitConnection';
import { AgentProject } from '../models/AgentProject';
import { AgentRepository } from '../models/AgentRepository';
import { AgentRun } from '../models/AgentRun';
import { AgentRunJob } from '../models/AgentRunJob';
import { AgentTask } from '../models/AgentTask';
import { AgentTaskWorkspace } from '../models/AgentTaskWorkspace';
import { AgentWorker } from '../models/AgentWorker';
import { AgentWorkerJobBuilder } from './AgentPipelineService';
import { AgentTaskWorkspaceService } from './AgentTaskWorkspaceService';
import { RepositoryResolverService } from './RepositoryResolverService';
import { assertValidSpec } from './PipelineSpecValidation';
import { workspaceKeyFor } from '../lib/workspaceRoots';

/**
 * `source.workspace.perTask`: a task's own directory under the worker's root, cloned from the role
 * directory, removed only after the platform says its pull request was merged.
 */
describe('task workspaces', () => {
  let sequelize: Sequelize;
  let project: AgentProject;
  let task: AgentTask;
  let worker: AgentWorker;

  beforeAll(async () => {
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false, models: Object.values(agentizModels) as any[] });
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await sequelize.sync({ force: true });
    project = await AgentProject.create({ name: 'Resto', slug: 'resto', ownerId: 1 } as any);
    task = await AgentTask.create({ projectId: project.id, externalId: 'local:1', title: 'Fix', status: 'queued', priority: 'normal' } as any);
    worker = await AgentWorker.create({
      name: 'worker-2', status: 'active', workspaceRoots: ['/prj/workspaces'],
      workspaces: [{ key: 'resto-web', path: '/prj/workspaces/resto-web' }],
    } as any);
  });

  afterAll(async () => sequelize.close());

  const perTaskRun = () => AgentRun.create({
    projectId: project.id, taskId: task.id, status: 'pending', trigger: 'manual', currentStageIndex: 0,
    proposalId: null, workspaceRevision: null,
    pipelineSnapshot: { stages: [], finalAction: { type: 'none' }, source: { kind: 'worker_workspace', workspace: { workerId: worker.id, workspaceKey: 'resto-web', perTask: true } } },
  } as any);

  it('runs in <root>/<key>--<task>, cloned from the role directory, and remembers it', async () => {
    const job = await AgentWorkerJobBuilder.enqueueRun(await perTaskRun());
    const expected = `/prj/workspaces/resto-web--${task.id.slice(0, 8)}`;
    expect(job.snapshot.workspace).toMatchObject({ path: expected, cloneFrom: '/prj/workspaces/resto-web', key: null });
    expect(job.workspaceKey).toBe(workspaceKeyFor(worker.id, expected));
    const row = await AgentTaskWorkspace.findOne({ where: { taskId: task.id } });
    expect(row).toMatchObject({ path: expected, basePath: '/prj/workspaces/resto-web', status: 'active' });
  });

  it('refuses a per-task run on a worker without roots, naming the fix', async () => {
    await worker.update({ workspaceRoots: null });
    await expect(AgentWorkerJobBuilder.enqueueRun(await perTaskRun())).rejects.toThrow(/setWorkspaceRoots/);
  });

  it('refuses perTask together with createIfMissing at save time', () => {
    expect(() => assertValidSpec({
      stages: [{ order: 1, role: 'dev', agentRoleKey: 'dev', runtime: { mode: 'host' } }],
      finalAction: { type: 'none' },
      source: { kind: 'worker_workspace', workspace: { workerId: 'w', path: '/prj/x', createIfMissing: true, perTask: true } },
    } as any)).toThrow(/perTask/);
  });

  async function rowWithPullRequest(state: 'open' | 'merged' | 'closed') {
    const job = await AgentWorkerJobBuilder.enqueueRun(await perTaskRun());
    await job.update({ status: 'succeeded' });
    const connection = await AgentGitConnection.create({
      provider: 'github', externalUserId: '1', username: 'octocat', status: 'active',
    } as any);
    const repository = await AgentRepository.create({
      connectionId: connection.id, provider: 'github', externalRepoId: '42',
      pathWithNamespace: 'acme/web', owner: 'acme', repo: 'web',
      webUrl: 'https://github.com/acme/web', defaultBranch: 'main',
    } as any);
    const row = (await AgentTaskWorkspace.findOne({ where: { taskId: task.id } }))!;
    await row.update({ repositoryId: repository.id, pullRequestNumber: '7', pullRequestUrl: 'https://github.com/acme/web/pull/7', pushedCommitSha: 'c'.repeat(40) });
    vi.spyOn(RepositoryResolverService, 'providerFor').mockResolvedValue({ pullRequestState: async () => state } as any);
    return row;
  }

  it('queues a removal on the owning worker once the pull request is merged', async () => {
    const row = await rowWithPullRequest('merged');

    expect(await AgentTaskWorkspaceService.sweepMerged()).toEqual({ checked: 1, queued: 1 });

    await row.reload();
    expect(row.status).toBe('removal_queued');
    const removal = await AgentRunJob.findOne({ where: { jobKind: 'workspace_remove' } });
    expect(removal).toMatchObject({ requiredWorkerId: worker.id, workspaceKey: workspaceKeyFor(worker.id, row.path), status: 'queued' });
    expect(removal!.snapshot.taskWorkspace).toMatchObject({ pushedCommitSha: 'c'.repeat(40), basePath: '/prj/workspaces/resto-web' });
  });

  it('leaves an open or closed-unmerged request alone', async () => {
    await rowWithPullRequest('closed');
    expect(await AgentTaskWorkspaceService.sweepMerged()).toEqual({ checked: 1, queued: 0 });
    expect(await AgentRunJob.count({ where: { jobKind: 'workspace_remove' } })).toBe(0);
  });

  it('waits while a rework round of the task is still queued in that directory', async () => {
    const row = await rowWithPullRequest('merged');
    await AgentWorkerJobBuilder.enqueueRun(await perTaskRun());
    expect(await AgentTaskWorkspaceService.sweepMerged()).toEqual({ checked: 1, queued: 0 });
    expect((await row.reload()).status).toBe('active');
  });

  it('a run of the task after the merge cancels a removal nobody has picked up yet', async () => {
    const row = await rowWithPullRequest('merged');
    await AgentTaskWorkspaceService.sweepMerged();
    await AgentWorkerJobBuilder.enqueueRun(await perTaskRun());
    expect((await AgentRunJob.findOne({ where: { jobKind: 'workspace_remove' } }))!.status).toBe('cancelled');
    expect((await row.reload()).status).toBe('active');
  });

  it('records the worker\'s answer on the row', async () => {
    const row = await rowWithPullRequest('merged');
    await AgentTaskWorkspaceService.sweepMerged();
    const removal = (await AgentRunJob.findOne({ where: { jobKind: 'workspace_remove' } }))!;
    await AgentTaskWorkspaceService.applyRemoveResult(removal, { status: 'failed', errorMessage: 'Task directory has uncommitted changes; kept' });
    expect(await row.reload()).toMatchObject({ status: 'remove_failed', lastError: 'Task directory has uncommitted changes; kept' });
  });
});
