import type {
  HarnessLimitProvider,
  HarnessLimitProviderContext,
  HarnessLimitSignal,
  HarnessLimitSnapshot,
  HarnessLimitWindow,
} from '../../app-agentiz/lib/harnessLimits';

type ObjectRecord = Record<string, unknown>;

function object(value: unknown): value is ObjectRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * `reset_time` is an RFC 3339 string. Anything outside a sane calendar range is dropped rather than
 * stored: a malformed moment would otherwise become a gate held for centuries (the same guard
 * Codex's reader has for its epoch seconds).
 */
function resetDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const date = new Date(value);
  const time = date.getTime();
  if (!Number.isFinite(time) || time < Date.UTC(2000, 0, 1) || time > Date.UTC(2100, 0, 1)) return null;
  return date;
}

/** What a person reads for the window's length. Unknown spellings are shown as the CLI wrote them. */
function windowTitle(bucket: ObjectRecord): string {
  const window = typeof bucket.window === 'string' ? bucket.window.trim() : '';
  const lower = window.toLowerCase();
  if (lower === 'weekly') return 'недельное окно';
  if (lower === 'daily') return 'суточное окно';
  if (/^(5h|5-hour|five[_ -]?hour|session)$/.test(lower)) return '5-часовое окно';
  if (window) return `окно ${window}`;
  return typeof bucket.name === 'string' && bucket.name.trim() ? bucket.name.trim() : 'окно';
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'group';
}

/**
 * `agy usage --json` carries its answer in `command.data` (`groups[].buckets[]`). The worker sends
 * that block as it is, but a hand-made report through `agentiz.reportHarnessUsage` may well paste
 * the whole envelope, so both are read.
 */
function usageData(raw: unknown): ObjectRecord | null {
  if (!object(raw)) return null;
  if (Array.isArray(raw.groups)) return raw;
  const command = raw.command;
  if (object(command) && object(command.data) && Array.isArray(command.data.groups)) return command.data;
  return null;
}

/**
 * Converts the `agy usage` groups into capacity-core windows. Groups and buckets stay
 * provider-defined: how many there are, and which models share one, is Google's to change and not
 * a business rule here — only the arithmetic and the reading are decided in this file.
 */
export function interpretAgyReport(raw: unknown, _ctx: HarnessLimitProviderContext): HarnessLimitSnapshot | null {
  const data = usageData(raw);
  if (!data) return null;
  const windows: HarnessLimitWindow[] = [];
  const taken = new Set<string>();
  for (const group of data.groups as unknown[]) {
    if (!object(group) || !Array.isArray(group.buckets)) continue;
    const groupName = typeof group.name === 'string' && group.name.trim() ? group.name.trim() : 'Gemini';
    for (const bucket of group.buckets as unknown[]) {
      if (!object(bucket)) continue;
      const remaining = bucket.remaining_fraction;
      if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
      const id = typeof bucket.id === 'string' && bucket.id.trim() ? bucket.id.trim() : `${slug(groupName)}-${windowTitle(bucket)}`;
      // Keys must be unique inside one snapshot, but a short, stable one is what a `stopPolicy`
      // threshold is written against — so the group is prefixed only when two buckets collide.
      const key = taken.has(id) ? `${slug(groupName)}:${id}` : id;
      if (taken.has(key)) continue;
      taken.add(key);
      windows.push({
        key,
        label: `Antigravity · ${groupName} · ${windowTitle(bucket)}`,
        // The CLI reports what is LEFT; the stored number stays "used" because `stopPolicy`
        // thresholds and every earlier sample compare against it. Two decimals keep a tenth of a
        // percent visible without the float noise of 1 - 0.9792000055….
        usedPercent: Math.round((1 - remaining) * 10_000) / 100,
        resetsAt: resetDate(bucket.reset_time),
        // `agy usage` prints «Weekly Limit Remaining 98%», so the panel says «осталось N%» too.
        meter: 'remaining',
        // Deliberately no sessionWindowMinutes: the plan's windows are named by the CLI, and
        // inventing a "full sessions left" count for them would be a number nobody can check.
      });
    }
  }
  if (windows.length === 0) return null;
  return { windows, meta: raw };
}

/**
 * A reset stated as a duration ("reset after 18h31m", "after 55s"), the way Google's quota errors
 * say it. Capped at two weeks: a longer figure is a parse accident, not a quota.
 */
function resetAfter(text: string, now: Date): Date | null {
  const match = /reset(?:s)?\s+(?:after|in)\s+((?:\d+(?:\.\d+)?\s*[hms]\s*)+)/i.exec(text);
  if (!match) return null;
  let seconds = 0;
  for (const part of match[1].matchAll(/(\d+(?:\.\d+)?)\s*([hms])/gi)) {
    const amount = Number(part[1]);
    const unit = part[2].toLowerCase();
    seconds += unit === 'h' ? amount * 3600 : unit === 'm' ? amount * 60 : amount;
  }
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 14 * 24 * 3600) return null;
  return new Date(now.getTime() + Math.ceil(seconds) * 1000);
}

/**
 * Wordings that mean "this machine is signed out", as the CLI prints them (taken from the shipped
 * binary and its changelog, not guessed). Checked **before** every quota pattern for the same
 * reason the Claude provider does: both stop the work, but a quota ends when a clock runs out and
 * a login only when somebody opens a browser on the worker machine.
 */
const AUTH_PATTERNS: Array<[RegExp, string]> = [
  [/authentication expired[.,]?\s*please log back in/i, 'agy-auth-expired'],
  // Both spellings name the CLI ("Run 'agy' to log in", "run 'agy login' to sign in"): a bare
  // "authentication required" is also what a git remote or a registry says, and one of those in a
  // failed stage must not close this machine's Gemini gate.
  [/(?:authentication required|not signed in)[.;]?\s*run ['`"]?agy\b/i, 'agy-not-signed-in'],
  // The changelog's own description of the dead-token failure: "an `UNAUTHENTICATED` (`401`) error".
  [/ERROR_CODE_UNAUTHENTICATED|\b401\b[^\n]{0,40}\bUNAUTHENTICATED\b|\bUNAUTHENTICATED\b[^\n]{0,40}\b401\b/i, 'agy-unauthenticated'],
];

export function classifyAgyFailure(errorText: string, _ctx: HarnessLimitProviderContext, now: Date = new Date()): HarnessLimitSignal | null {
  const text = errorText.trim();
  if (!text) return null;

  for (const [pattern, matched] of AUTH_PATTERNS) {
    if (pattern.test(text)) return { kind: 'auth', matched };
  }

  // A rolling 5-hour window and the weekly one are quotas that end by themselves, but only the
  // text knows when — and it rarely says, so null selects the core's own backoff/reset schedule.
  if (/5-hour usage limit reached/i.test(text)) {
    return { kind: 'exhausted', windowKey: '5h', resumeAt: resetAfter(text, now), matched: 'agy-5h-limit' };
  }
  // `(?<!disk )`: "Disk quota exceeded" is the operating system's EDQUOT, a full disk and not a plan.
  if (/NON_RETRYABLE_QUOTA_EXCEEDED|(?:weekly|usage) limit (?:reached|exceeded|exhausted)|(?<!disk )quota (?:is |has been |was )?(?:exhausted|exceeded|depleted)|your ai credits balance is/i.test(text)) {
    return { kind: 'exhausted', resumeAt: resetAfter(text, now), matched: 'agy-quota-exhausted' };
  }

  // Google's per-minute capacity refusals: seconds, not windows. The reset hint, when present, is
  // honoured; otherwise the core's short throttling backoff applies.
  if (/exhausted your capacity|RESOURCE_EXHAUSTED|too many requests|rate[ _-]?limit[ _-]?(?:exceeded|reached|hit)|(?:status|http|code)\D{0,12}\b429\b/i.test(text)) {
    return { kind: 'throttled', resumeAt: resetAfter(text, now), matched: 'agy-rate-limit' };
  }
  return null;
}

export const agyLimitProvider: HarnessLimitProvider = {
  id: 'app-agentiz-agy-limits:agy',
  handles: (harnessKey) => harnessKey === 'agy',
  // The bucket set is whatever `agy usage` returns, so windows are declared only when telemetry arrives.
  declareWindows: () => [],
  classifyFailure: (errorText, ctx) => classifyAgyFailure(errorText, ctx),
  interpretReport: (raw, ctx) => interpretAgyReport(raw, ctx),
};
