import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nodeknit/app-adminizer', () => ({
  AdminizerField: (): PropertyDecorator => (_target: object, _key: string | symbol): void => {},
  AdminizerModel: (): ClassDecorator => (_target: Function): void => {},
  AbstractNotificationService: class {
    protected adminizer: any;
    constructor(adminizer: any) {
      this.adminizer = adminizer;
    }
  },
}));
import type { Model, ModelStatic } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import * as agentizModels from '../models';
import { AgentActivity } from '../models/AgentActivity';
import { AgentProject } from '../models/AgentProject';
import { AgentRun } from '../models/AgentRun';
import { AgentRunJob } from '../models/AgentRunJob';
import { AgentTask } from '../models/AgentTask';
import { AgentWorkspaceProposal } from '../models/AgentWorkspaceProposal';
import { AgentWorkerApiService } from './AgentWorkerApiService';

/**
 * The proposal-lifecycle activities, emitted from the worker-result handlers. The distinctions
 * that matter: auto-approve passes `waiting_review` only in transit and must announce nothing,
 * while `requireApproval` parks there for real and must; a pushed/failed action job tells the
 * owner what happened to the change they approved.
 */
describe('AgentWorkerApiService activity emits', () => {
  let sequelize: Sequelize;
  let run: AgentRun;
  let task: AgentTask;
  let proposal: AgentWorkspaceProposal;
  let job: AgentRunJob;

  beforeAll(async () => {
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false, models: Object.values(agentizModels) as any[] });
    // Building the schema is ~40 CREATE TABLEs and costs more than everything these nine tests
    // assert put together, so it happens once for the whole file. What changes between tests is
    // rows, and `clearAllRows` below is what takes them away again.
    await sequelize.sync({ force: true });
  });

  afterAll(async () => sequelize.close());

  /**
   * The whole database, emptied. The table list is taken from the Sequelize instance itself rather
   * than written out here, because a table missing from a hand-kept list is a row surviving into
   * the next test — one that passes alone and fails in company. sqlite has no TRUNCATE and does
   * enforce foreign keys on this connection (`PRAGMA foreign_keys = 1`), so this is a plain DELETE
   * per table in the order sequelize itself drops in: dependents before the rows they point at.
   */
  async function clearAllRows(): Promise<void> {
    const sorted = sequelize.modelManager.getModelsTopoSortedByForeignKey();
    // Only null when the models gained a foreign-key cycle, in which case no order is safe and
    // saying so beats deleting in an arbitrary one.
    if (!sorted) throw new Error('Model graph has a foreign-key cycle: no safe delete order.');
    for (const model of sorted as unknown as Array<ModelStatic<Model>>) {
      // `force` matters the day one of these models turns paranoid: a soft delete would leave the
      // row exactly where the next test can still read it.
      await model.destroy({ where: {}, force: true });
    }
  }

  // Every test starts from an empty database, so none of them can come to lean on a neighbour's
  // rows — the same guarantee `sync({ force: true })` used to give per test, now at the price of
  // one DELETE per table instead of a rebuild of the whole schema.
  beforeEach(clearAllRows);

  async function setUp(finalAction: Record<string, unknown>) {
    const project = await AgentProject.create({ name: 'Owned', slug: 'owned', ownerId: 1 } as any);
    task = await AgentTask.create({ projectId: project.id, externalId: 'local:1', title: 'Fix auth', status: 'running', priority: 'normal' } as any);
    run = await AgentRun.create({
      projectId: project.id, taskId: task.id, status: 'running', trigger: 'manual', currentStageIndex: 0,
      workspaceRevision: 1,
      pipelineSnapshot: { stages: [], finalAction, source: { kind: 'worker_workspace' } },
    } as any);
    proposal = await AgentWorkspaceProposal.create({
      projectId: project.id, taskId: task.id, repositoryId: null, workerId: 'worker-1',
      workspaceKey: 'repo', workspacePath: '/srv/repo', reservationKey: 'worker-1:repo',
      initialRunId: run.id, latestRunId: run.id, revision: 1, latestDiffId: null,
      baseSha: null, baseBranch: null, remote: 'origin', remoteUrl: null,
      remoteBaseSha: null, expectedTreeSha: null, targetMode: 'new',
      targetBranch: 'agentiz/fix-auth', commitMessage: 'Fix auth', status: 'working',
    } as any);
    await run.update({ proposalId: proposal.id });
    job = await AgentRunJob.create({
      runId: run.id, projectId: project.id, jobKind: 'pipeline', proposalId: proposal.id,
      status: 'running', priority: 100, attempt: 1, snapshot: { proposal: { revision: 1 } },
    } as any);
  }

  const successPayload = () => ({
    schemaVersion: 1, attempt: 1, leaseToken: 't', resultId: 'r1',
    status: 'succeeded' as const,
    summary: 'сделано',
    fileOps: [{ op: 'upsert', path: 'a.txt', content: 'x', encoding: 'utf-8' }],
    patch: 'diff --git a b',
    treeSha: 'b'.repeat(40),
    baseSha: 'a'.repeat(40),
    git: { baseBranch: 'main', remote: 'origin', remoteUrl: 'git@github.com:acme/repo.git' },
  });

  it('announces proposal.waiting_review when requireApproval parks the change', async () => {
    await setUp({ type: 'commit', requireApproval: true, targetBranch: { mode: 'new' } });

    await (AgentWorkerApiService as any).applyWorkspacePipelineResult(job, run, task, successPayload(), 'сделано');

    expect((await proposal.reload()).status).toBe('waiting_review');
    const rows = await AgentActivity.findAll({ where: { type: 'proposal.waiting_review' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ proposalId: proposal.id, runId: run.id, taskId: task.id });
    expect(rows[0].data).toMatchObject({ revision: 1 });
    // The run itself finished too — deliberately a second record, collapsed by the push layer.
    expect(await AgentActivity.count({ where: { type: 'run.succeeded' } })).toBe(1);
  });

  it('stays silent about a review that auto-approve resolved in transit', async () => {
    await setUp({ type: 'commit', targetBranch: { mode: 'new' } });

    await (AgentWorkerApiService as any).applyWorkspacePipelineResult(job, run, task, successPayload(), 'сделано');

    expect((await proposal.reload()).status).toBe('apply_queued');
    expect(await AgentActivity.count({ where: { type: 'proposal.waiting_review' } })).toBe(0);
  });

  it('announces a failed run that still left something to review', async () => {
    await setUp({ type: 'commit', targetBranch: { mode: 'new' } });

    await (AgentWorkerApiService as any).applyWorkspacePipelineResult(job, run, task, {
      ...successPayload(), status: 'failed', errorMessage: 'последняя стадия упала',
    }, 'частично');

    expect((await proposal.reload()).status).toBe('waiting_review');
    expect(await AgentActivity.count({ where: { type: 'proposal.waiting_review' } })).toBe(1);
    expect(await AgentActivity.count({ where: { type: 'run.failed' } })).toBe(1);
  });

  it('releases the workspace when a successful run changed nothing', async () => {
    await setUp({ type: 'commit', targetBranch: { mode: 'current' } });

    await (AgentWorkerApiService as any).applyWorkspacePipelineResult(job, run, task, {
      ...successPayload(), fileOps: [], patch: undefined,
    }, 'нечего сохранять');

    expect((await proposal.reload()).status).toBe('reset_queued');
    expect((await run.reload()).status).toBe('succeeded');
    expect((await task.reload()).status).toBe('done');
    expect(await AgentActivity.count({ where: { type: 'proposal.waiting_review' } })).toBe(0);
  });

  it('still parks an empty successful run when the spec asks for approval', async () => {
    await setUp({ type: 'commit', requireApproval: true, targetBranch: { mode: 'current' } });

    await (AgentWorkerApiService as any).applyWorkspacePipelineResult(job, run, task, {
      ...successPayload(), fileOps: [], patch: undefined,
    }, 'нечего сохранять');

    expect((await proposal.reload()).status).not.toBe('reset_queued');
  });

  it('announces proposal.pushed with the commit when the action job lands', async () => {
    await setUp({ type: 'commit', targetBranch: { mode: 'new' } });
    await proposal.update({ status: 'apply_queued' });
    const actionJob = await AgentRunJob.create({
      runId: run.id, projectId: run.projectId, jobKind: 'workspace_commit_push', proposalId: proposal.id,
      status: 'running', priority: 50, attempt: 1, snapshot: { proposal: { revision: 1 } },
    } as any);

    await (AgentWorkerApiService as any).applyWorkspaceActionResult(actionJob, {
      schemaVersion: 1, attempt: 1, leaseToken: 't', resultId: 'r2', status: 'succeeded', commitSha: 'd'.repeat(40),
    });

    const rows = await AgentActivity.findAll({ where: { type: 'proposal.pushed' } });
    expect(rows).toHaveLength(1);
    expect(rows[0].data).toMatchObject({ commitSha: 'd'.repeat(40) });
    expect(rows[0].body).toContain('dddddddddddd');
  });

  it('announces proposal.push_failed when the action job fails', async () => {
    await setUp({ type: 'commit', targetBranch: { mode: 'new' } });
    await proposal.update({ status: 'apply_queued' });
    const actionJob = await AgentRunJob.create({
      runId: run.id, projectId: run.projectId, jobKind: 'workspace_commit_push', proposalId: proposal.id,
      status: 'running', priority: 50, attempt: 1, snapshot: { proposal: { revision: 1 } },
    } as any);

    await (AgentWorkerApiService as any).applyWorkspaceActionResult(actionJob, {
      schemaVersion: 1, attempt: 1, leaseToken: 't', resultId: 'r3', status: 'failed', errorMessage: 'remote rejected',
    });

    const rows = await AgentActivity.findAll({ where: { type: 'proposal.push_failed' } });
    expect(rows).toHaveLength(1);
    expect(rows[0].body).toContain('remote rejected');
    expect((await proposal.reload()).status).toBe('push_failed');
  });

  describe('transient delivery failures (smm-director, 2026-12-07/08)', () => {
    async function pushJob() {
      await setUp({ type: 'commit', targetBranch: { mode: 'current' } });
      await proposal.update({ status: 'applying' });
      return AgentRunJob.create({
        runId: run.id, projectId: run.projectId, jobKind: 'workspace_commit_push', proposalId: proposal.id,
        status: 'running', priority: 50, attempt: 1, workerId: 'worker-1', requiredWorkerId: 'worker-1',
        snapshot: { proposal: { revision: 1 }, workspace: { workerId: 'worker-1', path: '/srv/repo' } },
      } as any);
    }
    const transient = (resultId: string) => ({
      schemaVersion: 1, attempt: 1, leaseToken: 't', resultId, status: 'failed' as const,
      errorMessage: "fatal: unable to access 'https://github.com/x/': Could not resolve host", errorClass: 'transient' as const,
    });

    it('re-queues the push instead of calling a person, keeping the directory reserved meanwhile', async () => {
      const actionJob = await pushJob();
      const before = Date.now();

      const answer = await (AgentWorkerApiService as any).applyWorkspaceActionResult(actionJob, transient('t1'));

      await actionJob.reload();
      expect(actionJob.status).toBe('queued');
      expect(actionJob.workerId).toBeNull();
      expect(actionJob.transientRetries).toBe(1);
      // Not refunded: the reaper reads attempt 0 as "never claimed" and would reopen the decision.
      expect(actionJob.attempt).toBe(1);
      expect(actionJob.availableAt.getTime()).toBeGreaterThanOrEqual(before + 29_000);
      expect(answer.proposalStatus).toBe('apply_queued');
      await proposal.reload();
      expect(proposal.status).toBe('apply_queued');
      expect(proposal.reservationKey).toBe('worker-1:repo');
      expect(await AgentActivity.count({ where: { type: 'proposal.push_failed' } })).toBe(0);
    });

    it('gives up into push_failed once the retries are spent', async () => {
      const actionJob = await pushJob();
      await actionJob.update({ transientRetries: 3 });

      await (AgentWorkerApiService as any).applyWorkspaceActionResult(actionJob, transient('t2'));

      expect((await proposal.reload()).status).toBe('push_failed');
      expect(await AgentActivity.count({ where: { type: 'proposal.push_failed' } })).toBe(1);
    });

    it('treats a failure without errorClass exactly as before — an older worker sends none', async () => {
      const actionJob = await pushJob();
      const { errorClass: _dropped, ...legacy } = transient('t3');

      await (AgentWorkerApiService as any).applyWorkspaceActionResult(actionJob, legacy);

      expect((await proposal.reload()).status).toBe('push_failed');
      expect((await actionJob.reload()).status).toBe('failed');
    });
  });

  it('records where a rejected revision was stashed, so it can be found again', async () => {
    await setUp({ type: 'commit', targetBranch: { mode: 'new' } });
    await proposal.update({ status: 'reset_queued' });
    const actionJob = await AgentRunJob.create({
      runId: run.id, projectId: run.projectId, jobKind: 'workspace_reset', proposalId: proposal.id,
      status: 'running', priority: 50, attempt: 1, snapshot: { proposal: { revision: 1 } },
    } as any);

    await (AgentWorkerApiService as any).applyWorkspaceActionResult(actionJob, {
      schemaVersion: 1, attempt: 1, leaseToken: 't', resultId: 'r5', status: 'succeeded',
      stashSha: 'e'.repeat(40), stashMessage: 'agentiz: proposal p revision 1',
      abandonedRef: 'refs/agentiz/abandoned/p',
    });

    await proposal.reload();
    // Released — and the receipt outlives the release, which is the whole point of the columns.
    expect(proposal.status).toBe('rejected');
    expect(proposal.reservationKey).toBeNull();
    expect(proposal.stashSha).toBe('e'.repeat(40));
    expect(proposal.abandonedRef).toBe('refs/agentiz/abandoned/p');
  });

  it('files a stash a later run found under the proposal it belonged to', async () => {
    await setUp({ type: 'commit', targetBranch: { mode: 'new' } });
    // The force-release shape: reservation already gone, nothing ever stashed it.
    await proposal.update({ status: 'rejected', reservationKey: null, stashSha: null });

    await (AgentWorkerApiService as any).recordRecoveredStash(job, {
      recoveredStash: { proposalId: proposal.id, stashSha: 'f'.repeat(40), stashMessage: 'agentiz: proposal x revision 1' },
    });

    expect((await proposal.reload()).stashSha).toBe('f'.repeat(40));
  });

  it('never overwrites the stash a proposal\'s own reset reported', async () => {
    await setUp({ type: 'commit', targetBranch: { mode: 'new' } });
    await proposal.update({ status: 'rejected', reservationKey: null, stashSha: 'a'.repeat(40) });

    await (AgentWorkerApiService as any).recordRecoveredStash(job, {
      recoveredStash: { proposalId: proposal.id, stashSha: 'f'.repeat(40) },
    });

    expect((await proposal.reload()).stashSha).toBe('a'.repeat(40));
  });

  it('announces proposal.reset_failed when the reset job fails', async () => {
    await setUp({ type: 'commit', targetBranch: { mode: 'new' } });
    await proposal.update({ status: 'reset_queued' });
    const actionJob = await AgentRunJob.create({
      runId: run.id, projectId: run.projectId, jobKind: 'workspace_reset', proposalId: proposal.id,
      status: 'running', priority: 50, attempt: 1, snapshot: { proposal: { revision: 1 } },
    } as any);

    await (AgentWorkerApiService as any).applyWorkspaceActionResult(actionJob, {
      schemaVersion: 1, attempt: 1, leaseToken: 't', resultId: 'r4', status: 'failed', errorMessage: 'dirty tree',
    });

    expect(await AgentActivity.count({ where: { type: 'proposal.reset_failed' } })).toBe(1);
    expect((await proposal.reload()).status).toBe('reset_failed');
  });
});
