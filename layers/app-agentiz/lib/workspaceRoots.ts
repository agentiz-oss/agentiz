/**
 * Where a worker's directories live, and which job is in one right now.
 *
 * Two questions the server answers alone, so that the worker no longer has to:
 *
 *  - **Which directory is busy.** `AgentRunJob.workspaceKey` names the directory a job works in —
 *    `<workerId>:<normalized path>` — and the claim refuses a candidate whose key is held by a
 *    `leased`/`running` job (`AgentJobClaimService`). That used to be a file lock on the worker plus
 *    a JSON walk over snapshots here; the lock could outlive the server's idea of "done" by the
 *    second it took the worker to leave, and a push queued by the result failed in that second
 *    (smm-director, 2026-12-07/08). The key is spelled from the *path*, never from the declared
 *    workspace name, because one directory can be named both ways (see the reservation check in
 *    `AgentPipelineService.buildSnapshot`).
 *  - **Where directories belong.** `AgentWorker.workspaceRoots` lists the parts of the machine's
 *    filesystem the operator set aside for agent work. A directory outside them still works — that
 *    is the pre-existing behaviour and the decision for now — but is named in a warning on the run
 *    log, the MCP answer and the panel, so scattered directories become visible instead of being
 *    discovered on a disk.
 */

import { isUnderGitPushRoot, normalizeGitPushRoot } from './workspaceGit';

/** Same normalization as push roots: trailing slashes and `.`/`..` segments are noise. */
export function normalizeWorkspacePath(raw: unknown): string {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  const parts: string[] = [];
  for (const part of value.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return normalizeGitPushRoot(`/${parts.join('/')}`);
}

/** The busy-key of a directory on one machine; null when either half is missing. */
export function workspaceKeyFor(workerId: unknown, path: unknown): string | null {
  const worker = String(workerId ?? '').trim();
  const directory = normalizeWorkspacePath(path);
  if (!worker || !directory) return null;
  return `${worker}:${directory}`;
}

/**
 * The key of a job from what it was queued with: its snapshot's workspace and the worker it is
 * pinned to. A job that does not work in a worker directory (a disposable checkout) has none and is
 * never held back by another job.
 */
export function jobWorkspaceKey(job: { snapshot?: unknown; requiredWorkerId?: string | null }): string | null {
  const workspace = (job.snapshot as { workspace?: { path?: unknown; workerId?: unknown } } | null)?.workspace;
  if (!workspace || typeof workspace.path !== 'string' || !workspace.path) return null;
  return workspaceKeyFor(workspace.workerId ?? job.requiredWorkerId, workspace.path);
}

export function normalizeWorkspaceRoots(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const roots: string[] = [];
  for (const item of raw) {
    const root = normalizeWorkspacePath(item);
    if (root && !roots.includes(root)) roots.push(root);
  }
  return roots;
}

/** The root a directory lies in, or null. */
export function workspaceRootFor(directory: string, roots: string[] | null | undefined): string | null {
  return (roots ?? []).find((root) => isUnderGitPushRoot(normalizeWorkspacePath(directory), root)) ?? null;
}

/**
 * The warning for a directory outside the worker's roots, or null when it is inside one.
 * Spelled once here so the run log, MCP and the panel say the same sentence.
 */
export function workspaceRootWarning(
  worker: { name: string; workspaceRoots?: string[] | null },
  directory: string,
): string | null {
  const roots = worker.workspaceRoots ?? [];
  if (workspaceRootFor(directory, roots)) return null;
  const where = roots.length
    ? `лежит вне корней воркспейсов воркера «${worker.name}» (${roots.join(', ')})`
    : `не попадает ни в один корень: у воркера «${worker.name}» корни воркспейсов не объявлены`;
  return `Папка ${normalizeWorkspacePath(directory)} ${where}. Пока это разрешено;`
    + ' объявите корень (agentiz.manageWorker {operation:"setWorkspaceRoots"}) или перенесите папку в него.';
}

/** Warnings for every declared workspace of a worker that sits outside its roots. */
export function workerWorkspaceWarnings(worker: {
  name: string;
  workspaceRoots?: string[] | null;
  workspaces?: Array<{ key: string; path: string }> | null;
}): string[] {
  return (worker.workspaces ?? [])
    .map((item) => {
      const warning = workspaceRootWarning(worker, item.path);
      return warning ? `«${item.key}»: ${warning}` : null;
    })
    .filter((item): item is string => item !== null);
}
