/**
 * "Who is in which directory of this worker" — one answer for MCP `agentiz.workerDetails` and the
 * panel's worker screen, so the two never disagree about the same folder.
 *
 * A directory can be held in two different senses, and both are shown because they end differently:
 *  - **busy** — a `leased`/`running` job with that `workspaceKey` is working in it right now. Ends by
 *    itself when the job reports; the claim keeps every other job of the directory queued meanwhile.
 *  - **reserved** — a workspace proposal (`reservationKey` set) owns the directory between runs: a
 *    diff waiting for review, a push queued or failed. Ends only with a decision on the proposal,
 *    which is why `push_failed` used to stop a role for hours; the panel links straight to it.
 *
 * Every directory the server knows about for the worker is listed — declared workspaces, plus any
 * path a live job or a reservation names — so a directory a spec named directly by `path` shows up
 * too, with the out-of-roots warning beside it.
 */

import { Op } from 'sequelize';
import { AgentRunJob } from '../models/AgentRunJob';
import { AgentTask } from '../models/AgentTask';
import { AgentWorkspaceProposal } from '../models/AgentWorkspaceProposal';
import { AgentTaskWorkspace } from '../models/AgentTaskWorkspace';
import type { AgentWorker } from '../models/AgentWorker';
import { normalizeWorkspacePath, workspaceKeyFor, workspaceRootFor, workspaceRootWarning } from './workspaceRoots';

export interface WorkspaceOccupancy {
  path: string;
  /** The declared workspace key, when the directory is declared on the worker. */
  key: string | null;
  label: string | null;
  projectId: string | null;
  /** The root it lies in; null = outside every root (then `warning` says so). */
  root: string | null;
  warning: string | null;
  busy: { jobId: string; jobKind: string; status: string; runId: string; since: Date } | null;
  reserved: {
    proposalId: string; status: string; taskId: string; taskTitle: string | null;
    latestRunId: string; lastError: string | null; since: Date;
  } | null;
  /** Jobs queued for this directory, kept back while it is busy. */
  waiting: number;
  /** Set when the directory is one task's own (`source.workspace.perTask`), removed after its PR is merged. */
  taskWorkspace: {
    taskId: string; status: string; pullRequestUrl: string | null; basePath: string; lastError: string | null;
  } | null;
}

export async function workerWorkspaceOccupancy(worker: AgentWorker): Promise<WorkspaceOccupancy[]> {
  const prefix = `${worker.id}:`;
  const [jobs, proposals, taskWorkspaces] = await Promise.all([
    AgentRunJob.findAll({
      where: {
        workspaceKey: { [Op.like]: `${prefix}%` },
        status: { [Op.in]: ['queued', 'released', 'leased', 'running'] },
      },
      attributes: ['id', 'jobKind', 'status', 'runId', 'workspaceKey', 'updatedAt'],
    }),
    AgentWorkspaceProposal.findAll({ where: { workerId: worker.id, reservationKey: { [Op.ne]: null } } }),
    AgentTaskWorkspace.findAll({ where: { workerId: worker.id, status: { [Op.ne]: 'removed' } } }),
  ]);
  const titles = new Map<string, string>();
  if (proposals.length) {
    const tasks = await AgentTask.findAll({
      where: { id: { [Op.in]: proposals.map((proposal) => proposal.taskId) } },
      attributes: ['id', 'title'],
    });
    for (const task of tasks) titles.set(task.id, task.title);
  }

  const rows = new Map<string, WorkspaceOccupancy>();
  const row = (rawPath: string): WorkspaceOccupancy => {
    const path = normalizeWorkspacePath(rawPath);
    let entry = rows.get(path);
    if (!entry) {
      entry = {
        path, key: null, label: null, projectId: null,
        root: workspaceRootFor(path, worker.workspaceRoots),
        warning: workspaceRootWarning(worker, path),
        busy: null, reserved: null, waiting: 0, taskWorkspace: null,
      };
      rows.set(path, entry);
    }
    return entry;
  };

  for (const declared of worker.workspaces ?? []) {
    if (!declared.path?.trim()) continue;
    const entry = row(declared.path);
    entry.key = declared.key;
    entry.label = declared.label ?? null;
    entry.projectId = declared.projectId ?? null;
  }
  for (const job of jobs) {
    const path = job.workspaceKey!.slice(prefix.length);
    const entry = row(path);
    if (job.status === 'leased' || job.status === 'running') {
      entry.busy = { jobId: job.id, jobKind: job.jobKind, status: job.status, runId: job.runId, since: job.updatedAt };
    } else {
      entry.waiting += 1;
    }
  }
  for (const proposal of proposals) {
    // `workspaceKeyFor` normalizes exactly as the job keys were, so both land on one row.
    const key = workspaceKeyFor(worker.id, proposal.workspacePath);
    if (!key) continue;
    row(key.slice(prefix.length)).reserved = {
      proposalId: proposal.id, status: proposal.status, taskId: proposal.taskId,
      taskTitle: titles.get(proposal.taskId) ?? null, latestRunId: proposal.latestRunId,
      lastError: proposal.lastError, since: proposal.updatedAt,
    };
  }
  for (const owned of taskWorkspaces) {
    row(owned.path).taskWorkspace = {
      taskId: owned.taskId, status: owned.status, pullRequestUrl: owned.pullRequestUrl,
      basePath: owned.basePath, lastError: owned.lastError,
    };
  }
  return [...rows.values()].sort((a, b) => a.path.localeCompare(b.path));
}
