import { Op } from 'sequelize';
import { AgentGitConnection } from '../models/AgentGitConnection';
import { AgentRepository } from '../models/AgentRepository';
import { AgentRunJob } from '../models/AgentRunJob';
import { AgentTaskWorkspace } from '../models/AgentTaskWorkspace';
import { AgentWorker } from '../models/AgentWorker';
import { workspaceKeyFor } from '../lib/workspaceRoots';
import { AgentPipelineService } from './AgentPipelineService';
import { RepositoryResolverService } from './RepositoryResolverService';

const SWEEP_INTERVAL_MS = Number(process.env.AGENTIZ_TASK_WORKSPACE_SWEEP_MS ?? 10 * 60_000);
/** How many open requests one sweep asks the platform about — a rate-limit guard, not a business rule. */
const SWEEP_BATCH = 50;

/**
 * Removes a task's own worker directory (`source.workspace.perTask`) once the pull request it
 * produced is merged — long form: `docs/guides/worker-workspaces.md`.
 *
 * The platform is asked, never inferred from git: a squash or rebase merge leaves no ancestry a
 * worker could check, and the request's own state is the one fact that means "this work is in".
 * Only `merged` removes anything. A request closed without merging leaves the directory, because it
 * can be reopened and the directory is the only copy of whatever was not pushed. Removal is a job
 * on the owning worker (`workspace_remove`), so it waits for the directory like any other job and
 * the worker refuses it if the directory holds anything beyond the pushed commit.
 */
export class AgentTaskWorkspaceService {
  private static timer: NodeJS.Timeout | null = null;

  static start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.sweepMerged().catch((error) => console.error('[AgentizTaskWorkspaces] sweep failed:', error));
    }, Math.max(SWEEP_INTERVAL_MS, 10_000));
    this.timer.unref?.();
  }

  static stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass: ask the platform about every open request of a live task directory. */
  static async sweepMerged(now = new Date()): Promise<{ checked: number; queued: number }> {
    const rows = await AgentTaskWorkspace.findAll({
      where: { status: 'active', pullRequestNumber: { [Op.ne]: null }, repositoryId: { [Op.ne]: null } },
      order: [['checkedAt', 'ASC']],
      limit: SWEEP_BATCH,
    });
    let queued = 0;
    for (const row of rows) {
      try {
        const state = await this.pullRequestState(row);
        await row.update({ checkedAt: now, lastError: null });
        if (state !== 'merged') continue;
        await row.update({ mergedAt: now });
        if (await this.queueRemoval(row)) queued += 1;
      } catch (error) {
        // A platform hiccup or a revoked token: try again next sweep, and leave the reason readable.
        await row.update({ checkedAt: now, lastError: error instanceof Error ? error.message : String(error) });
      }
    }
    return { checked: rows.length, queued };
  }

  private static async pullRequestState(row: AgentTaskWorkspace) {
    const repository = await AgentRepository.findByPk(row.repositoryId!);
    if (!repository) throw new Error(`repository ${row.repositoryId} no longer exists`);
    const connection = await AgentGitConnection.findByPk(repository.connectionId);
    if (!connection) throw new Error(`connection of repository ${repository.id} no longer exists`);
    const provider = await RepositoryResolverService.providerFor(repository, connection);
    return provider.pullRequestState(row.pullRequestNumber!);
  }

  /**
   * Queues the removal on the owning worker. Skipped — and retried by the next sweep — while any job
   * of the directory is still queued or running: a rework round queued after the merge must not have
   * its directory deleted from under it.
   */
  static async queueRemoval(row: AgentTaskWorkspace): Promise<boolean> {
    const workspaceKey = workspaceKeyFor(row.workerId, row.path);
    const live = await AgentRunJob.count({
      where: { workspaceKey, status: { [Op.in]: ['queued', 'released', 'leased', 'running'] } },
    });
    if (live > 0) return false;
    const worker = await AgentWorker.findByPk(row.workerId);
    if (!worker || worker.status === 'revoked') {
      await row.update({ status: 'remove_failed', lastError: `worker ${row.workerId} is gone; remove ${row.path} by hand` });
      return false;
    }
    await AgentRunJob.create({
      runId: row.lastRunId,
      projectId: row.projectId,
      jobKind: 'workspace_remove',
      proposalId: null,
      status: 'queued', priority: 60, attempt: 0, workerId: null,
      repositoryId: null,
      requiredWorkerId: row.workerId,
      leaseTokenHash: null, lockedUntil: null, availableAt: new Date(),
      cancelRequestedAt: null, cancelReason: null,
      snapshot: {
        schemaVersion: 1,
        jobKind: 'workspace_remove',
        runId: row.lastRunId,
        workspace: { workerId: row.workerId, key: null, path: row.path, createIfMissing: false },
        taskWorkspace: {
          id: row.id, basePath: row.basePath, pushedCommitSha: row.pushedCommitSha,
          branch: row.branch, workspaceRoots: worker.workspaceRoots ?? [],
        },
      },
      result: null, lastError: null,
    });
    await row.update({ status: 'removal_queued' });
    await AgentPipelineService.log(row.lastRunId, row.projectId, null, 'info',
      `PR ${row.pullRequestUrl ?? row.pullRequestNumber} слит — папка задачи ${row.path} будет удалена`,
      { taskWorkspaceId: row.id });
    return true;
  }

  static async applyRemoveResult(
    job: AgentRunJob,
    payload: { status: string; errorMessage?: string; summary?: string },
  ): Promise<Record<string, unknown>> {
    const id = (job.snapshot.taskWorkspace as { id?: string } | undefined)?.id;
    const row = id ? await AgentTaskWorkspace.findByPk(id) : null;
    const message = payload.errorMessage ?? payload.summary ?? null;
    if (payload.status === 'succeeded') {
      await job.update({ status: 'succeeded', result: payload as Record<string, unknown>, lockedUntil: null, lastError: null });
      // Only a row still waiting for this removal: a task run again meanwhile has re-activated it.
      if (row?.status === 'removal_queued') await row.update({ status: 'removed', removedAt: new Date(), lastError: null });
      await AgentPipelineService.log(job.runId, job.projectId, null, 'info',
        payload.summary ?? `Папка задачи ${row?.path ?? ''} удалена`, { jobId: job.id });
    } else {
      await job.update({ status: payload.status === 'cancelled' ? 'cancelled' : 'failed', result: payload as Record<string, unknown>, lockedUntil: null, lastError: message });
      if (row?.status === 'removal_queued') await row.update({ status: 'remove_failed', lastError: message });
      await AgentPipelineService.log(job.runId, job.projectId, null, 'warn',
        `Папка задачи ${row?.path ?? ''} не удалена: ${message ?? 'неизвестная причина'}`, { jobId: job.id });
    }
    return { schemaVersion: 1, deduplicated: false, terminalRunStatus: null, taskWorkspaceStatus: row ? (await row.reload()).status : null };
  }
}
