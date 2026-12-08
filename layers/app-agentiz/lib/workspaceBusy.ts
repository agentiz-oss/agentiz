/**
 * A run whose worker directory is reserved by another proposal that will settle without anyone —
 * a run still working on it, or a push/reset already queued — is not misconfigured, it is early.
 * Failing it threw away every scheduled launch (a standup at 05:30) that happened to land while
 * the role was busy with something else. Such a run stays `pending` with
 * `waitingReason: 'workspace_reserved'`, and the job reaper retries the enqueue until the directory
 * frees up (or `RUN_WORKSPACE_WAIT_MAX_MS` passes, after which it fails as before).
 *
 * Reservations that wait for a person (`waiting_review`, `push_failed`, `reset_failed`) still fail
 * at once: nothing would release them by itself, and the error names the run screen to act on.
 */
export class WorkspaceBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceBusyError';
  }
}

export const SELF_SETTLING_PROPOSAL_STATUSES = ['working', 'continuing', 'apply_queued', 'applying', 'reset_queued', 'resetting'];

export const RUN_WORKSPACE_WAIT_MAX_MS = Number(process.env.AGENTIZ_RUN_WORKSPACE_WAIT_MAX_MS ?? 6 * 60 * 60_000);

export function isWorkspaceBusy(error: unknown): error is WorkspaceBusyError {
  return error instanceof WorkspaceBusyError;
}
