import { describe, expect, it } from 'vitest';
import { agyLimitProvider, classifyAgyFailure, interpretAgyReport } from './agyLimitProvider';
import type { HarnessLimitProviderContext } from '../../app-agentiz/lib/harnessLimits';

const context: HarnessLimitProviderContext = {
  worker: { id: 'w1', name: 'worker-2', hostname: 'host', timezone: 'Asia/Ho_Chi_Minh' },
  subscription: { id: 's1', authKind: 'subscription' },
};

/** What `agy usage --json` really returned on a signed-in machine (the `command.data` block). */
const DATA = {
  description: 'Within each group, models share a weekly limit.',
  groups: [{
    name: 'Gemini Models',
    description: 'Models within this group: Gemini 4 Hydrogen',
    buckets: [{
      id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly',
      remaining_fraction: 0.979200005531311, reset_time: '2026-12-20T05:42:15Z',
    }],
  }],
};

describe('interpretAgyReport', () => {
  it('reads the real weekly bucket and keeps the payload as it came', () => {
    const report = interpretAgyReport(DATA, context)!;
    expect(report.windows).toHaveLength(1);
    const [window] = report.windows;
    expect(window.key).toBe('gemini-weekly');
    expect(window.label).toBe('Antigravity · Gemini Models · недельное окно');
    expect(window.resetsAt?.toISOString()).toBe('2026-12-20T05:42:15.000Z');
    expect(report.meta).toBe(DATA);
  });

  it('stores what is spent and reads it as what is left', () => {
    const [window] = interpretAgyReport(DATA, context)!.windows;
    // 97.92 % left ⇒ 2.08 % used: the number stopPolicy thresholds compare against…
    expect(window.usedPercent).toBe(2.08);
    // …and only the sentence is inverted, which is how `agy usage` itself prints it.
    expect(window.meter).toBe('remaining');
    // No session window is claimed for this plan.
    expect(window.sessionWindowMinutes).toBeUndefined();
  });

  it('accepts the whole command envelope too, as a hand-made report would paste it', () => {
    const report = interpretAgyReport({ status: 'SUCCESS', command: { name: 'usage', data: DATA } }, context)!;
    expect(report.windows.map((window) => window.key)).toEqual(['gemini-weekly']);
  });

  it('reads every group and bucket, prefixing a key only when two collide', () => {
    const report = interpretAgyReport({
      groups: [
        { name: 'Gemini Models', buckets: [{ id: 'weekly', window: 'weekly', remaining_fraction: 0.5 }] },
        { name: 'Image Models', buckets: [{ id: 'weekly', window: 'weekly', remaining_fraction: 1 }, { id: 'daily', window: 'daily', remaining_fraction: 0 }] },
      ],
    }, context)!;
    expect(report.windows.map((window) => window.key)).toEqual(['weekly', 'image-models:weekly', 'daily']);
    expect(report.windows.map((window) => window.usedPercent)).toEqual([50, 0, 100]);
    expect(report.windows[0].resetsAt).toBeNull();
  });

  it('names an unknown window as the CLI spelled it instead of hiding it', () => {
    const [window] = interpretAgyReport({ groups: [{ name: 'G', buckets: [{ id: 'x', window: 'monthly', remaining_fraction: 0.2 }] }] }, context)!.windows;
    expect(window.label).toBe('Antigravity · G · окно monthly');
  });

  it('drops a malformed reset moment rather than gating until the year 9999', () => {
    const [window] = interpretAgyReport({ groups: [{ name: 'G', buckets: [
      { id: 'a', window: 'weekly', remaining_fraction: 0.5, reset_time: '9999-01-01T00:00:00Z' },
    ] }] }, context)!.windows;
    expect(window.resetsAt).toBeNull();
  });

  it('rejects empty, malformed and out-of-range reports', () => {
    expect(interpretAgyReport(null, context)).toBeNull();
    expect(interpretAgyReport({}, context)).toBeNull();
    expect(interpretAgyReport({ groups: [] }, context)).toBeNull();
    expect(interpretAgyReport({ groups: [{ name: 'G', buckets: [{ id: 'a', remaining_fraction: 1.5 }, { id: 'b', remaining_fraction: -0.1 }, { id: 'c' }] }] }, context)).toBeNull();
    // A signed-out CLI answers a sentence; the worker never sends it, but a hand report might.
    expect(interpretAgyReport('Error: Please sign in to view account usage.', context)).toBeNull();
  });
});

describe('classifyAgyFailure', () => {
  const NOW = new Date('2026-12-13T00:00:00.000Z');
  const classify = (text: string) => classifyAgyFailure(text, context, NOW);

  it.each([
    ['Error: not signed in; run \'agy login\' to sign in', 'agy-not-signed-in'],
    ['Error: authentication required. Run \'agy\' to log in, then retry.', 'agy-not-signed-in'],
    ['Authentication expired. Please log back in.', 'agy-auth-expired'],
    ['stream failed: code ERROR_CODE_UNAUTHENTICATED', 'agy-unauthenticated'],
    ['request failed with an UNAUTHENTICATED (401) error', 'agy-unauthenticated'],
  ])('reads %s as a dead login on this machine', (text, matched) => {
    expect(classify(text)).toEqual({ kind: 'auth', matched });
  });

  it('checks the login before any quota wording', () => {
    expect(classify('Authentication expired. Please log back in. (usage limit reached)')?.kind).toBe('auth');
  });

  it.each([
    ['5-hour usage limit reached', '5h'],
    ['rpc error: NON_RETRYABLE_QUOTA_EXCEEDED', undefined],
    ['Weekly limit reached', undefined],
    ['Your quota is exhausted for this model', undefined],
    ['Your AI credits balance is too low to cover this request', undefined],
  ])('reads %s as an exhausted quota', (text, windowKey) => {
    const signal = classify(text)!;
    expect(signal.kind).toBe('exhausted');
    expect(signal.windowKey).toBe(windowKey);
  });

  it('honours a reset stated as a duration', () => {
    expect(classify('weekly limit reached. Your quota will reset after 18h31m.')?.resumeAt?.toISOString())
      .toBe('2026-12-13T18:31:00.000Z');
    expect(classify('You have exhausted your capacity on this model. Your quota will reset after 55s.'))
      .toMatchObject({ kind: 'throttled', resumeAt: new Date('2026-12-13T00:00:55.000Z') });
  });

  it.each([
    'You have exhausted your capacity on this model.',
    'rpc error: code = RESOURCE_EXHAUSTED',
    'Too many requests',
    'rate limit exceeded',
    'HTTP status 429',
  ])('reads %s as a short throttle', (text) => {
    expect(classify(text)).toMatchObject({ kind: 'throttled', resumeAt: null });
  });

  it.each([
    '',
    'context window exceeded',
    'input token count exceeds the maximum',
    // The operating system's own quota: a full disk is not a plan limit.
    'write failed: Disk quota exceeded',
    // Somebody else's wording for a login: a git remote must not close the Gemini gate.
    'remote: Authentication required for https://github.com/org/repo.git',
    'gcloud: UNAUTHENTICATED: request had invalid authentication credentials',
    'line 429: syntax error',
  ])('does not mistake %j for an account limit', (text) => {
    expect(classify(text)).toBeNull();
  });
});

describe('agyLimitProvider', () => {
  it('serves only the agy harness and declares no windows ahead of telemetry', () => {
    expect(agyLimitProvider.handles('agy')).toBe(true);
    expect(agyLimitProvider.handles('codex')).toBe(false);
    expect(agyLimitProvider.handles('claude')).toBe(false);
    expect(agyLimitProvider.declareWindows()).toEqual([]);
  });
});
