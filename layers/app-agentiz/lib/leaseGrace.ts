/**
 * A server restart must not cost the work running on the workers.
 *
 * A job lease lasts 60 s and the worker renews it every 20 s, so a server that is down longer than
 * that comes back to leases that expired *while nobody could renew them*. Treating those as dead
 * workers answered the first heartbeat after the restart with 409 "Lease expired": the worker
 * stopped a healthy agent, the reaper re-queued the job and the stage started from scratch — every
 * deploy that took more than about a minute killed every run in flight.
 *
 * So for a while after this process starts, an expired lease is not evidence of anything: the
 * worker that holds it still has the lease token and is retrying its heartbeat. Both sides of the
 * decision read this one function — `requireLeasedJob` accepts such a lease (and the heartbeat
 * renews it), and the reaper does not reclaim leases at all until the grace is over. A worker that
 * really died during the outage is noticed `AGENTIZ_LEASE_RESTART_GRACE_MS` later than it would
 * have been, which is the whole price.
 *
 * The grace counts from process start, not from the moment the port opens, so it also has to cover
 * migrations and mounting; the worker's side (heartbeats that keep retrying, a result retried for
 * ~14 minutes) is what makes a ten-minute outage survivable at all.
 */

const STARTED_AT_KEY = Symbol.for('agentiz.serverStartedAt');

/** Module state on a `Symbol.for` global: under tsx this file can be instantiated twice. */
const startedAt: number = (() => {
  const global = globalThis as unknown as Record<symbol, number | undefined>;
  if (typeof global[STARTED_AT_KEY] !== 'number') global[STARTED_AT_KEY] = Date.now();
  return global[STARTED_AT_KEY] as number;
})();

export const LEASE_RESTART_GRACE_MS = Number(process.env.AGENTIZ_LEASE_RESTART_GRACE_MS ?? 5 * 60_000);

/** True while leases that expired before or during the restart are still honoured. */
export function inLeaseRestartGrace(now: number = Date.now()): boolean {
  return now < startedAt + LEASE_RESTART_GRACE_MS;
}

/** Whether a lease ending at `lockedUntil` counts as expired right now. */
export function leaseExpired(lockedUntil: Date | null | undefined, now: number = Date.now()): boolean {
  if (!lockedUntil || lockedUntil.getTime() >= now) return false;
  return !inLeaseRestartGrace(now);
}
