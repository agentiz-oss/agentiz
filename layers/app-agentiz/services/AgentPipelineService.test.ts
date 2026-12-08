import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from 'vitest';
vi.mock('@nodeknit/app-adminizer', () => ({
  AdminizerField: (): PropertyDecorator => (_target: object, _key: string | symbol): void => {},
  AdminizerModel: (): ClassDecorator => (_target: Function): void => {},
}));
import { Sequelize } from 'sequelize-typescript';
import * as agentizModels from '../models';
import { AgentProject } from '../models/AgentProject';
import { AgentRun } from '../models/AgentRun';
import { AgentTask } from '../models/AgentTask';
import { AgentWorker } from '../models/AgentWorker';
import { AgentWorkspaceProposal } from '../models/AgentWorkspaceProposal';
import { AgentRole } from '../models/AgentRole';
import { AgentPipelineService, AgentWorkerJobBuilder } from './AgentPipelineService';
import { AgentJobReaperService } from './AgentJobReaperService';
import { AgentRunJob } from '../models/AgentRunJob';
import { WorkspaceBusyError } from '../lib/workspaceBusy';
import { VERDICT_PROMPT_INSTRUCTION } from '../lib/runVerdict';

/**
 * The reservation guard in `buildSnapshot`. A workspace is one directory on one worker, but a spec
 * may name it either by declared key or by absolute path — and the two names must not buy two
 * reservations on the same checkout.
 */
describe('AgentWorkerJobBuilder workspace reservation', () => {
  let sequelize: Sequelize;
  let project: AgentProject;
  let task: AgentTask;
  let worker: AgentWorker;

  const snapshotFor = (workspace: Record<string, unknown>): Record<string, unknown> => ({
    stages: [],
    finalAction: { type: 'commit', targetBranch: { mode: 'new' } },
    source: { kind: 'worker_workspace', workspace },
  });

  const reserve = async (name: string) => AgentWorkspaceProposal.create({
    projectId: project.id, taskId: task.id, repositoryId: null, workerId: worker.id,
    workspaceKey: name, workspacePath: '/srv/repo', reservationKey: `${worker.id}:${name}`,
    initialRunId: 'run-0', latestRunId: 'run-0', revision: 1, latestDiffId: null,
    baseSha: 'a'.repeat(40), baseBranch: 'main', remote: 'origin', remoteUrl: 'git@github.com:acme/repo.git',
    remoteBaseSha: 'a'.repeat(40), expectedTreeSha: 'b'.repeat(40), targetMode: 'new',
    targetBranch: 'agentiz/fix', commitMessage: 'Fix', status: 'waiting_review',
  } as any);

  const runFor = async (workspace: Record<string, unknown>) => AgentRun.create({
    projectId: project.id, taskId: task.id, status: 'pending', trigger: 'manual', currentStageIndex: 0,
    proposalId: null, workspaceRevision: null, pipelineSnapshot: snapshotFor(workspace),
  } as any);

  beforeAll(async () => {
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false, models: Object.values(agentizModels) as any[] });
  });

  beforeEach(async () => {
    await sequelize.sync({ force: true });
    project = await AgentProject.create({ name: 'Test', slug: 'test', ownerId: 1 } as any);
    task = await AgentTask.create({ projectId: project.id, externalId: 'local:1', title: 'Fix auth', status: 'queued', priority: 'normal' } as any);
    worker = await AgentWorker.create({
      name: 'worker-1', status: 'active', workspaces: [{ key: 'repo', path: '/srv/repo', git: { pushEnabled: true } }],
      capabilities: { workspaceGit: true },
    } as any);
  });

  afterAll(async () => sequelize.close());

  // The incident this test exists for: a spec rewritten from `path` to `workspaceKey` kept pointing
  // at the same checkout, but the guard only compared reservation keys, so the run was queued and
  // died on the worker's on-disk marker instead — naming a proposal nobody could locate.
  it('rejects a key-named run while the same path is reserved under its path name', async () => {
    const reservation = await reserve('/srv/repo');
    const run = await runFor({ workerId: worker.id, workspaceKey: 'repo' });
    await expect(AgentWorkerJobBuilder.buildSnapshot(run)).rejects.toThrow(
      new RegExp(`Workspace "repo" \\(/srv/repo\\) is reserved by proposal ${reservation.id}`),
    );
  });

  it('rejects a path-named run while the same path is reserved under its declared key', async () => {
    const reservation = await reserve('repo');
    const run = await runFor({ workerId: worker.id, path: '/srv/repo' });
    await expect(AgentWorkerJobBuilder.buildSnapshot(run)).rejects.toThrow(
      new RegExp(`Workspace "/srv/repo" is reserved by proposal ${reservation.id}`),
    );
  });

  // The snapshot is the only thing the worker reads, so an opt-out that never reaches it is not an
  // opt-out. Absent means stash — including for every spec written before the field existed.
  it('defaults the dirty-workspace policy to stash, including for specs written before the field', async () => {
    const run = await runFor({ workerId: worker.id, workspaceKey: 'repo' });
    await expect(AgentWorkerJobBuilder.buildSnapshot(run)).resolves.toMatchObject({
      workspace: { stashDirty: true },
    });
  });

  it('carries the opt-out to the worker', async () => {
    const run = await runFor({ workerId: worker.id, workspaceKey: 'repo', stashDirty: false });
    await expect(AgentWorkerJobBuilder.buildSnapshot(run)).resolves.toMatchObject({
      workspace: { stashDirty: false },
    });
  });

  it('ignores a released reservation on the same directory', async () => {
    const stale = await reserve('/srv/repo');
    await stale.update({ status: 'pushed', reservationKey: null });
    const run = await runFor({ workerId: worker.id, workspaceKey: 'repo' });
    await expect(AgentWorkerJobBuilder.buildSnapshot(run)).resolves.toMatchObject({
      workspace: { path: '/srv/repo', key: 'repo' },
    });
  });

  it('tells a reservation that settles by itself apart from one waiting for a person', async () => {
    const reservation = await reserve('repo');
    const run = await runFor({ workerId: worker.id, workspaceKey: 'repo' });
    await expect(AgentWorkerJobBuilder.buildSnapshot(run)).rejects.not.toBeInstanceOf(WorkspaceBusyError);
    await reservation.update({ status: 'working' });
    await expect(AgentWorkerJobBuilder.buildSnapshot(run)).rejects.toBeInstanceOf(WorkspaceBusyError);
  });

  // A standup fired by schedule while the director was still busy used to fail outright.
  it('parks a run on a busy directory and queues it once the directory frees', async () => {
    const reservation = await reserve('repo');
    await reservation.update({ status: 'working' });
    const run = await runFor({ workerId: worker.id, workspaceKey: 'repo' });
    const spy = vi.spyOn(AgentPipelineService, 'createRun').mockResolvedValueOnce(run);
    const parked = await AgentPipelineService.runTask(task.id, 'schedule');
    spy.mockRestore();
    await parked.reload();
    expect(parked).toMatchObject({ status: 'pending', waitingReason: 'workspace_reserved' });
    expect(await AgentRunJob.count({ where: { runId: run.id } })).toBe(0);

    expect((await AgentJobReaperService.sweepOnce()).queuedWaitingRuns).toBe(0);
    await reservation.update({ status: 'pushed', reservationKey: null });
    expect((await AgentJobReaperService.sweepOnce()).queuedWaitingRuns).toBe(1);
    expect(await AgentRunJob.count({ where: { runId: run.id, status: 'queued' } })).toBe(1);
  });

  it('lets the run that owns the reservation continue', async () => {
    const reservation = await reserve('repo');
    const run = await runFor({ workerId: worker.id, workspaceKey: 'repo' });
    await run.update({ proposalId: reservation.id, workspaceRevision: 1 });
    await reservation.update({ latestRunId: run.id });
    await expect(AgentWorkerJobBuilder.buildSnapshot(run)).resolves.toMatchObject({
      workspace: { path: '/srv/repo' },
    });
  });
});

/**
 * `stage.verdict` is a flow property carried into the job snapshot beside `onFail`, and only a
 * verdict stage's prompt should carry the marker instruction.
 */
describe('AgentWorkerJobBuilder verdict stage', () => {
  let sequelize: Sequelize;
  let project: AgentProject;
  let task: AgentTask;

  beforeAll(async () => {
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false, models: Object.values(agentizModels) as any[] });
  });

  beforeEach(async () => {
    await sequelize.sync({ force: true });
    project = await AgentProject.create({ name: 'Test', slug: 'test', ownerId: 1 } as any);
    task = await AgentTask.create({ projectId: project.id, externalId: 'local:1', title: 'Fix auth', status: 'queued', priority: 'normal' } as any);
    await AgentRole.create({
      projectId: project.id, key: 'tester', title: 'Tester', systemPrompt: 'You test things.',
    } as any);
    await AgentRole.create({
      projectId: project.id, key: 'implementer', title: 'Implementer', systemPrompt: 'You implement things.',
    } as any);
  });

  afterAll(async () => sequelize.close());

  it('appends the marker instruction only to a stage with verdict: true', async () => {
    const run = await AgentRun.create({
      projectId: project.id, taskId: task.id, status: 'pending', trigger: 'manual', currentStageIndex: 0,
      pipelineSnapshot: {
        stages: [
          { order: 1, role: 'implement', agentRoleKey: 'implementer', onFail: 'stop', runtime: { mode: 'host' } },
          { order: 2, role: 'test', agentRoleKey: 'tester', onFail: 'stop', verdict: true, runtime: { mode: 'host' } },
        ],
        finalAction: { type: 'none' },
      },
    } as any);
    const snapshot = await AgentWorkerJobBuilder.buildSnapshot(run) as any;
    expect(snapshot.stages[0].verdict).toBe(false);
    expect(snapshot.stages[0].systemPrompt).toBe('You implement things.');
    expect(snapshot.stages[1].verdict).toBe(true);
    expect(snapshot.stages[1].systemPrompt).toBe(`You test things.\n\n${VERDICT_PROMPT_INSTRUCTION}`);
  });
});
