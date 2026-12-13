import { describe, expect, it } from 'vitest';
import { inLeaseRestartGrace, LEASE_RESTART_GRACE_MS, leaseExpired } from './leaseGrace';

describe('lease grace after a server restart', () => {
  const now = Date.now();
  const longAgo = new Date(now - 10 * 60_000);

  it('honours a lease that expired while the server was down, right after start', () => {
    expect(inLeaseRestartGrace(now)).toBe(true);
    expect(leaseExpired(longAgo, now)).toBe(false);
  });

  it('treats an expired lease as expired once the grace is over', () => {
    const later = now + LEASE_RESTART_GRACE_MS + 1000;
    expect(inLeaseRestartGrace(later)).toBe(false);
    expect(leaseExpired(new Date(later - 1000), later)).toBe(true);
  });

  it('never calls a live lease expired, nor a job with no lease', () => {
    const later = now + LEASE_RESTART_GRACE_MS + 1000;
    expect(leaseExpired(new Date(later + 30_000), later)).toBe(false);
    expect(leaseExpired(null, later)).toBe(false);
  });
});
