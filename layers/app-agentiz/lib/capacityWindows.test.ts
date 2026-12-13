import { describe, expect, it } from 'vitest';
import {
  dueWindowPoints,
  parsePoints,
  pickWindow,
  readingAgeMs,
  usedNow,
  windowClosed,
  windowMinutes,
  type WindowReading,
} from './capacityWindows';

const at = (iso: string) => new Date(iso);
const claude: WindowReading[] = [
  { key: '5h', usedPercent: 53, resetsAt: '2026-12-13T08:40:00.000Z', observedAt: '2026-12-13T07:09:00.000Z', sessionWindowMinutes: 300 },
  { key: 'weekly', usedPercent: 68, resetsAt: '2026-12-16T11:00:00.000Z', sessionWindowMinutes: 300 },
];
const codex: WindowReading[] = [
  { key: 'codex:primary', usedPercent: 7, resetsAt: '2026-12-13T09:43:47.000Z' },
  { key: 'codex:secondary', usedPercent: 17, resetsAt: '2026-12-19T05:14:40.000Z' },
];

describe('pickWindow', () => {
  it('finds the short and weekly window of either harness by role, and a literal key', () => {
    expect(pickWindow(claude, 'short')?.key).toBe('5h');
    expect(pickWindow(claude, 'weekly')?.key).toBe('weekly');
    expect(pickWindow(codex, 'short')?.key).toBe('codex:primary');
    expect(pickWindow(codex, 'weekly')?.key).toBe('codex:secondary');
    expect(pickWindow(codex, 'codex:secondary')?.key).toBe('codex:secondary');
    expect(pickWindow(codex, 'nope')).toBeNull();
    expect(pickWindow(null, 'short')).toBeNull();
  });
});

describe('windowMinutes', () => {
  it('the weekly window is a week even though Claude reports a 300 minute session hint on it', () => {
    expect(windowMinutes(claude[1])).toBe(10080);
    expect(windowMinutes(claude[0])).toBe(300);
    expect(windowMinutes(codex[0])).toBe(300);
    expect(windowMinutes({ key: 'gemini-weekly', sessionWindowMinutes: 120 })).toBe(120);
    expect(windowMinutes({ key: 'x' })).toBe(300);
  });
});

describe('usedNow', () => {
  it('counts a window that has already reset as empty, and a missing percent as 0', () => {
    expect(usedNow(claude[0], at('2026-12-13T07:30:00Z'))).toBe(53);
    expect(usedNow(claude[0], at('2026-12-13T08:41:00Z'))).toBe(0);
    expect(windowClosed(claude[0], at('2026-12-13T08:41:00Z'))).toBe(true);
    expect(usedNow({ key: '5h' }, at('2026-12-13T07:30:00Z'))).toBe(0);
  });
  it('measures how old a reading is', () => {
    expect(readingAgeMs(claude[0], at('2026-12-13T07:19:00Z'))).toBe(10 * 60_000);
    expect(readingAgeMs(codex[0], at('2026-12-13T07:19:00Z'))).toBeNull();
  });
});

describe('dueWindowPoints', () => {
  const base = { points: parsePoints(undefined), lateMinutes: 30, reopenClosed: false };
  // 5h window 03:40 → 08:40: start 03:40, mid 06:10.
  it('fires the start the moment the window opens and the middle 2h30 later, not before', () => {
    expect(dueWindowPoints({ ...base, window: claude[0], now: at('2026-12-13T03:39:00Z') })).toEqual([]);
    expect(dueWindowPoints({ ...base, window: claude[0], now: at('2026-12-13T03:41:00Z') }).map((p) => p.name)).toEqual(['start']);
    expect(dueWindowPoints({ ...base, window: claude[0], now: at('2026-12-13T06:11:00Z') }).map((p) => p.name)).toEqual(['mid']);
  });
  it('a point more than the allowance late is skipped, not caught up', () => {
    expect(dueWindowPoints({ ...base, window: claude[0], now: at('2026-12-13T04:30:00Z') })).toEqual([]);
    expect(dueWindowPoints({ ...base, window: claude[0], now: at('2026-12-13T07:00:00Z') })).toEqual([]);
  });
  it('shows both points when both are within the allowance (a short custom spacing)', () => {
    const due = dueWindowPoints({ ...base, points: parsePoints('a:0, b:10'), window: claude[0], now: at('2026-12-13T03:55:00Z') });
    expect(due.map((p) => p.name)).toEqual(['a', 'b']);
  });
  it('a closed window is a signal to reopen only for a harness that does not reopen itself', () => {
    const closed = at('2026-12-13T08:41:00Z');
    expect(dueWindowPoints({ ...base, window: claude[0], now: closed })).toEqual([]);
    const due = dueWindowPoints({ ...base, reopenClosed: true, window: claude[0], now: closed });
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ name: 'reopen', kind: 'reopen' });
    expect(due[0].at.toISOString()).toBe('2026-12-13T08:40:00.000Z');
  });
  it('no window or no resetsAt means nothing is due and nothing throws', () => {
    expect(dueWindowPoints({ ...base, window: null, now: at('2026-12-13T07:00:00Z') })).toEqual([]);
    expect(dueWindowPoints({ ...base, window: { key: '5h' }, now: at('2026-12-13T07:00:00Z') })).toEqual([]);
  });
});

describe('parsePoints', () => {
  it('reads name:minutes pairs and falls back to start/mid on anything it cannot read', () => {
    expect(parsePoints('start:0, mid:150, late:240')).toEqual([
      { name: 'start', offsetMinutes: 0 }, { name: 'mid', offsetMinutes: 150 }, { name: 'late', offsetMinutes: 240 },
    ]);
    expect(parsePoints('garbage')).toEqual(parsePoints(undefined));
    expect(parsePoints('')).toEqual(parsePoints(undefined));
  });
});
