/**
 * Where a task's own directory lives (`source.workspace.perTask`), spelled in one place.
 *
 * `<root>/<key>--<task>`: `root` is the worker's workspace root the role directory lies in (or its
 * first root, when the role directory is still outside every root), `key` is the declared key of the
 * role directory or, for a spec that named it by path, its last segment, and `task` is the first
 * eight characters of the task id. Deterministic, so every later run of the task — a rework round
 * started by a comment — lands in the same directory, and readable, so a person looking at
 * `/prj/workspaces` sees which role and which task a directory is for.
 */

import { normalizeWorkspacePath, workspaceRootFor } from './workspaceRoots';

const UNSAFE = /[^a-zA-Z0-9._-]+/g;

export function taskWorkspaceName(baseKey: string | null, basePath: string, taskId: string): string {
  const base = (baseKey || normalizeWorkspacePath(basePath).split('/').pop() || 'workspace').replace(UNSAFE, '-');
  const task = taskId.replace(UNSAFE, '').slice(0, 8) || 'task';
  return `${base}--${task}`;
}

export function taskWorkspacePath(
  worker: { name: string; workspaceRoots?: string[] | null },
  baseKey: string | null,
  basePath: string,
  taskId: string,
): string {
  const roots = worker.workspaceRoots ?? [];
  if (!roots.length) {
    throw new Error(
      `source.workspace.perTask needs a workspace root on worker "${worker.name}" to create task directories in`
      + ' — agentiz.manageWorker {operation:"setWorkspaceRoots"}',
    );
  }
  const root = workspaceRootFor(basePath, roots) ?? roots[0];
  return `${normalizeWorkspacePath(root)}/${taskWorkspaceName(baseKey, basePath, taskId)}`;
}
