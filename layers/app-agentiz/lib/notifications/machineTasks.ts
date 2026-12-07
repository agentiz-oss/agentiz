import { Op } from 'sequelize';
import { AgentActivity } from '../../models/AgentActivity';
import type { AgentTask } from '../../models/AgentTask';
import { activityTypeDef } from './activityTypes';
import { machineTasksMode } from './policySettings';

/**
 * Tasks nobody asked for in person — filed by an agent through the Agent API (a director handing
 * work to its sub-agents) or by a workflow node — produce a stream of routine events: a run
 * finished, failed, pushed, opened a PR. One card per event is noise to the person whose phone it
 * is: they did not create that work and do not manage it, the director does.
 *
 * So those events stay in the project's feed (the journal is complete regardless, and the director
 * reads it through `GET /activities` of the Agent API), wake nobody one by one, and are summed up
 * once an hour in a single `digest.machine_tasks` activity. A request **to** people is not
 * routine and is never in this list — `approval.requested` always goes out.
 *
 * The policy can turn it back: `machineTasks: "notify"` in a pipeline, project or defaults scope.
 * A task with `createdBy` NULL (a person, a tracker, anything older than the column) is untouched.
 */
export const MACHINE_ROUTINE_TYPES: ReadonlySet<string> = new Set([
  'run.succeeded',
  'run.failed',
  'run.cancelled',
  'proposal.pushed',
  'pr.opened',
  'approval.decided',
]);

export const DIGEST_TYPE = 'digest.machine_tasks';

/** How long a digest gathers, counted from the first quiet event after the previous digest. */
export const DIGEST_WINDOW_MS = Math.max(60_000, Number(process.env.AGENTIZ_MACHINE_DIGEST_MINUTES ?? 60) * 60_000);
const TICK_MS = 5 * 60_000;
/** Nothing older than this is summed: a server that was down for a week does not send a week. */
const LOOKBACK_MS = 24 * 3600_000;

export function isMachineTask(task: Pick<AgentTask, 'createdBy'> | null | undefined): boolean {
  return task?.createdBy === 'agent' || task?.createdBy === 'flow';
}

/** True when this event goes to the feed and the digest instead of being delivered on its own. */
export function quietForMachineTask(
  type: string,
  task: Pick<AgentTask, 'createdBy'> | null | undefined,
  projectId: string | null,
  pipelineSpecId?: string | null,
): boolean {
  if (!MACHINE_ROUTINE_TYPES.has(type) || !isMachineTask(task)) return false;
  return machineTasksMode(projectId, pipelineSpecId) === 'digest';
}

export interface DigestSummary {
  projectId: string;
  count: number;
  byType: Record<string, number>;
  failures: string[];
  from: Date;
  to: Date;
}

/** The summaries that are due now, one per project — pure over the rows, for tests. */
export function dueDigests(
  quiet: Array<Pick<AgentActivity, 'projectId' | 'type' | 'title' | 'createdAt'>>,
  lastDigestAt: Map<string, Date>,
  now: Date,
): DigestSummary[] {
  const byProject = new Map<string, typeof quiet>();
  for (const row of quiet) {
    if (!row.projectId) continue;
    const cursor = lastDigestAt.get(row.projectId);
    if (cursor && row.createdAt <= cursor) continue;
    const list = byProject.get(row.projectId) ?? [];
    list.push(row);
    byProject.set(row.projectId, list);
  }
  const due: DigestSummary[] = [];
  for (const [projectId, rows] of byProject) {
    rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const first = rows[0].createdAt;
    if (now.getTime() - first.getTime() < DIGEST_WINDOW_MS) continue;
    const byType: Record<string, number> = {};
    for (const row of rows) byType[row.type] = (byType[row.type] ?? 0) + 1;
    due.push({
      projectId,
      count: rows.length,
      byType,
      failures: rows.filter((row) => row.type === 'run.failed').map((row) => row.title).slice(-3),
      from: first,
      to: now,
    });
  }
  return due;
}

function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

/** «готово 12 · ошибка 2 · pull request 1» — badges from the catalogue, biggest first. */
export function digestText(summary: DigestSummary): { title: string; body: string } {
  const parts = Object.entries(summary.byType)
    .sort((a, b) => b[1] - a[1])
    .map(([type, n]) => `${activityTypeDef(type).badge} ${n}`);
  const lines = [parts.join(' · ')];
  if (summary.failures.length) lines.push(`Упали: ${summary.failures.join('; ')}`);
  return {
    title: `${summary.count} ${plural(summary.count, 'событие', 'события', 'событий')} по задачам агентов`,
    body: lines.join('\n'),
  };
}

/** One pass: sends every digest that is due. Returns how many were sent. */
export async function sendMachineTaskDigests(now: Date = new Date()): Promise<number> {
  const since = new Date(now.getTime() - LOOKBACK_MS);
  const rows = await AgentActivity.findAll({
    where: { type: { [Op.in]: [...MACHINE_ROUTINE_TYPES] }, createdAt: { [Op.gte]: since } },
    attributes: ['projectId', 'type', 'title', 'createdAt', 'data'],
  });
  // JSON is filtered here, not in SQL: postgres and sqlite share no JSON operators.
  const quiet = rows.filter((row) => (row.data as Record<string, unknown> | null)?.quiet === true);
  if (!quiet.length) return 0;

  const projectIds = [...new Set(quiet.map((row) => row.projectId).filter(Boolean))] as string[];
  // The journal is the cursor: the last digest of a project is where the next one starts.
  const digests = await AgentActivity.findAll({
    where: { type: DIGEST_TYPE, projectId: { [Op.in]: projectIds }, createdAt: { [Op.gte]: since } },
    attributes: ['projectId', 'createdAt'],
  });
  const lastDigestAt = new Map<string, Date>();
  for (const digest of digests) {
    const current = lastDigestAt.get(digest.projectId!);
    if (!current || digest.createdAt > current) lastDigestAt.set(digest.projectId!, digest.createdAt);
  }

  const { ActivityService } = await import('../../services/ActivityService');
  let sent = 0;
  for (const summary of dueDigests(quiet, lastDigestAt, now)) {
    const { title, body } = digestText(summary);
    const recorded = await ActivityService.record({
      type: DIGEST_TYPE,
      projectId: summary.projectId,
      title,
      body,
      data: { count: summary.count, byType: summary.byType, from: summary.from.toISOString(), to: summary.to.toISOString() },
    });
    if (recorded) sent += 1;
  }
  return sent;
}

const TIMER_KEY = Symbol.for('agentiz.machineTaskDigest.timer');

export function startMachineTaskDigest(): void {
  const holder = globalThis as unknown as Record<symbol, NodeJS.Timeout | undefined>;
  if (holder[TIMER_KEY]) return;
  holder[TIMER_KEY] = setInterval(() => {
    sendMachineTaskDigests().catch((error) => console.error('[agentiz] machine-task digest failed', error));
  }, TICK_MS);
  holder[TIMER_KEY]!.unref?.();
}

export function stopMachineTaskDigest(): void {
  const holder = globalThis as unknown as Record<symbol, NodeJS.Timeout | undefined>;
  if (holder[TIMER_KEY]) clearInterval(holder[TIMER_KEY]);
  holder[TIMER_KEY] = undefined;
}
