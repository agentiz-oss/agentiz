/**
 * Reading a subscription's windows the way a flow needs to: "which window", "how full right now",
 * "which moment of it has arrived". Pure — no database, no clock — so the whole of it is tested as
 * a function of its arguments (`capacityWindows.test.ts`); the nodes that use it are in
 * `lib/workflow/capacityNodes.ts`.
 *
 * Why it exists: a flow could not see subscription limits at all, so «начало и середина 5-часового
 * окна» was started from outside by a script that read `agentiz.capacity` every five minutes. The
 * numbers were already on the server (the worker reports them every two minutes); only the nodes
 * that read them were missing.
 */

export interface WindowReading {
  key: string;
  usedPercent?: number | null;
  resetsAt?: string | null;
  observedAt?: string | null;
  sessionWindowMinutes?: number | null;
}

/**
 * The two windows every harness has in some spelling. A flow names the *role* of a window, not its
 * key, so one graph works for any harness: `short` is the session window a standup is paced by,
 * `weekly` is the long one that stops everything. A literal key (`5h`, `codex:primary`) is also
 * accepted for a subscription whose windows are none of these.
 */
export const WINDOW_ALIASES: Record<string, string[]> = {
  short: ['5h', 'codex:primary'],
  weekly: ['weekly', 'codex:secondary'],
};

/** Length of a window when the subscription does not say (Codex reports `resetsAt` but not the length). */
const KNOWN_MINUTES: Record<string, number> = { '5h': 300, 'codex:primary': 300, weekly: 10080, 'codex:secondary': 10080 };
const FALLBACK_MINUTES = 300;

export function pickWindow(windows: WindowReading[] | null | undefined, selector: string): WindowReading | null {
  const list = Array.isArray(windows) ? windows : [];
  const wanted = WINDOW_ALIASES[selector] ?? [selector];
  for (const key of wanted) {
    const found = list.find((window) => window.key === key);
    if (found) return found;
  }
  return null;
}

export function windowMinutes(window: WindowReading): number {
  // A known key wins over the reported hint: Claude's `weekly` window carries `sessionWindowMinutes: 300`,
  // which is the length of the *session* the panel draws it against, not of the week.
  const known = KNOWN_MINUTES[window.key];
  if (known) return known;
  const reported = Number(window.sessionWindowMinutes);
  return Number.isFinite(reported) && reported > 0 ? reported : FALLBACK_MINUTES;
}

function time(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** True when the window has run out and nothing has replaced it yet. */
export function windowClosed(window: WindowReading, now: Date): boolean {
  const resets = time(window.resetsAt);
  return resets !== null && resets <= now.getTime();
}

/**
 * Used percent as of `now`. A window past its `resetsAt` counts as empty: the report that would say
 * so arrives up to two minutes late, and a limit that has already reset must not keep a branch shut.
 */
export function usedNow(window: WindowReading, now: Date): number {
  if (windowClosed(window, now)) return 0;
  const used = Number(window.usedPercent);
  return Number.isFinite(used) ? used : 0;
}

/** Age of the reading in ms, or null when the subscription never said when it looked. */
export function readingAgeMs(window: WindowReading, now: Date): number | null {
  const observed = time(window.observedAt);
  return observed === null ? null : Math.max(0, now.getTime() - observed);
}

export interface WindowPointSpec {
  name: string;
  /** Minutes after the window opened. */
  offsetMinutes: number;
}

/** The default pacing of a standup: when the window opens and in its middle. */
export const DEFAULT_POINTS: WindowPointSpec[] = [
  { name: 'start', offsetMinutes: 0 },
  { name: 'mid', offsetMinutes: 150 },
];

export interface DuePoint {
  name: string;
  /** The moment this point belongs to. A `reopen` point is stamped with the `resetsAt` that closed. */
  at: Date;
  windowStart: Date;
  kind: 'point' | 'reopen';
}

export interface DueInput {
  window: WindowReading | null;
  points: WindowPointSpec[];
  /** How long after its moment a point may still fire; later it is skipped, not caught up. */
  lateMinutes: number;
  /**
   * A window that opens only when something runs (Codex) never replaces itself, so «the window has
   * closed» is the signal to start work rather than to wait. Claude's is kept open by Agentiz.
   */
  reopenClosed: boolean;
  now: Date;
}

/**
 * Points whose moment has come and is not yet too late, soonest first. Nothing here knows whether a
 * point already fired — the caller keeps that (durably) and matches by `name` and `at` within
 * `SAME_POINT_TOLERANCE_MS`, because `resetsAt` drifts a little between reports.
 */
export function dueWindowPoints(input: DueInput): DuePoint[] {
  const { window, points, lateMinutes, reopenClosed, now } = input;
  const resets = window ? time(window.resetsAt) : null;
  if (!window || resets === null) return [];
  if (resets <= now.getTime()) {
    return reopenClosed
      ? [{ name: 'reopen', at: new Date(resets), windowStart: new Date(resets - windowMinutes(window) * 60_000), kind: 'reopen' }]
      : [];
  }
  const start = resets - windowMinutes(window) * 60_000;
  const due: DuePoint[] = [];
  for (const point of points) {
    const at = start + point.offsetMinutes * 60_000;
    const lateBy = now.getTime() - at;
    if (lateBy >= 0 && lateBy <= lateMinutes * 60_000) {
      due.push({ name: point.name, at: new Date(at), windowStart: new Date(start), kind: 'point' });
    }
  }
  return due.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** `resetsAt` wobbles by up to a minute between two reports of one window; ten is generous and safe. */
export const SAME_POINT_TOLERANCE_MS = 10 * 60_000;

export function parsePoints(raw: unknown): WindowPointSpec[] {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_POINTS;
  const text = String(raw);
  // «start:0, mid:150» — a name and the minutes after the window opened, comma separated.
  const points: WindowPointSpec[] = [];
  for (const part of text.split(/[,;]+/).map((item) => item.trim()).filter(Boolean)) {
    const match = /^([a-zA-Z][a-zA-Z0-9_-]{0,30})\s*[:=]\s*(\d{1,5})$/.exec(part);
    if (!match) return DEFAULT_POINTS;
    points.push({ name: match[1], offsetMinutes: Number(match[2]) });
  }
  return points.length ? points : DEFAULT_POINTS;
}
