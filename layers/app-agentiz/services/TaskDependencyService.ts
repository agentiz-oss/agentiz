import { Op } from 'sequelize';
import { AgentTask } from '../models/AgentTask';
import { AgentTaskComment } from '../models/AgentTaskComment';
import { AgentApprovalRequest } from '../models/AgentApprovalRequest';
import {
  AgentTaskDependency,
  TASK_DEPENDENCY_CONDITIONS,
  type TaskDependencyCondition,
} from '../models/AgentTaskDependency';
import {
  AGENTIZ_TASK_RELEASED,
  emitAgentizEvent,
  taskEventPayload,
  type AgentizTaskReleasedPayload,
} from '../lib/workflow/events';

/**
 * «Задача ждёт задачу» — what a director used to keep in its head as a `hold` tag and a note
 * «сниму, когда…», kept by the platform instead.
 *
 * The contract, end to end:
 * 1. An edge `taskId → dependsOnTaskId` is written (Agent API, MCP, panel). Adding it checks the
 *    project boundary and refuses a cycle.
 * 2. While a task has an edge that is not met, `agentiz.task.trigger` drops every event of that
 *    task (created, updated, commented) **before** counting a round, so waiting costs nothing and
 *    a remark on a waiting task does not burn the rework limit.
 * 3. Whenever a task's status changes (the `AgentTask` hook) the edges pointing at it are judged;
 *    a sweep every minute catches the status writes that bypass instance hooks (bulk updates).
 * 4. When the last edge of a task is met and the task is still `new`, `agentiz.task.released` is
 *    emitted exactly once — the graph that listens to it starts the work through its usual stages.
 *
 * A task that waits for something cancelled, or for a «да» the board did not give, is **blocked**:
 * it is not started, its `workflowStatus` says why, and the director decides (remove the edge,
 * cancel the task, re-plan). Blocked is re-judged like waiting, so a reopened and finished task
 * unblocks it.
 */

export class TaskDependencyError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export interface DependencyInput {
  /** The task to wait for. */
  taskId?: string;
  /** Or the request to people (approval) to wait for — resolved to its task. */
  approvalId?: string;
  condition?: string;
  note?: string;
}

export interface DependencyView {
  id: string;
  taskId: string;
  dependsOnTaskId: string;
  condition: TaskDependencyCondition;
  state: 'waiting' | 'met' | 'blocked';
  note: string | null;
  createdByName: string | null;
  satisfiedAt: Date | null;
  blockedAt: Date | null;
  blockedReason: string | null;
  releasedAt: Date | null;
  createdAt: Date;
  /** The task on the other end of the edge, as it stands now. */
  other: { id: string; title: string; status: string; workflowStatus: string | null; tags: string[] } | null;
}

const HUMAN_REQUEST_TAG = 'human:request';
const CLOSED = new Set(['done', 'cancelled', 'ignored']);
const SWEEP_MS = Number(process.env.AGENTIZ_TASK_DEPENDENCY_SWEEP_MS ?? 60_000);
const MAX_EDGES_PER_TASK = 30;

type Verdict = { state: 'met' } | { state: 'waiting' } | { state: 'blocked'; reason: string };

function short(title: string, max = 70): string {
  const text = title.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function stateOf(edge: AgentTaskDependency): DependencyView['state'] {
  if (edge.satisfiedAt) return 'met';
  if (edge.blockedAt) return 'blocked';
  return 'waiting';
}

function normalizeCondition(value: unknown): TaskDependencyCondition {
  if (value === undefined || value === null || value === '') return 'done';
  const condition = String(value).trim() as TaskDependencyCondition;
  if (!TASK_DEPENDENCY_CONDITIONS.includes(condition)) {
    throw new TaskDependencyError(400, `condition must be one of ${TASK_DEPENDENCY_CONDITIONS.join(', ')}`);
  }
  return condition;
}

/**
 * The whole judgement of one edge, pure so it can be tested without a database.
 * `approvalStatus` is the latest approval of the awaited task, when it has one.
 */
export function judgeDependency(
  condition: TaskDependencyCondition,
  awaited: { title: string; status: string; tags: string[] | null } | null,
  approvalStatus: string | null,
): Verdict {
  if (!awaited) return { state: 'blocked', reason: 'задача, которую ждём, удалена' };
  const name = `«${short(awaited.title)}»`;
  const isRequest = (awaited.tags ?? []).includes(HUMAN_REQUEST_TAG);

  if (condition === 'settled') {
    return CLOSED.has(awaited.status) ? { state: 'met' } : { state: 'waiting' };
  }
  if (condition === 'approved' && isRequest && approvalStatus) {
    if (approvalStatus === 'approved') return { state: 'met' };
    if (approvalStatus === 'pending') return { state: 'waiting' };
    return {
      state: 'blocked',
      reason: approvalStatus === 'rejected' ? `на запрос ${name} ответили «нет»` : `запрос ${name} закрыт без ответа`,
    };
  }
  if (awaited.status === 'done') return { state: 'met' };
  if (awaited.status === 'cancelled' || awaited.status === 'ignored') {
    return { state: 'blocked', reason: `${name} ${awaited.status === 'cancelled' ? 'отменена' : 'снята'}` };
  }
  return { state: 'waiting' };
}

/** Whether adding `from → to` closes a cycle, given the project's other edges. Pure. */
export function wouldCycle(edges: Array<{ taskId: string; dependsOnTaskId: string }>, from: string, to: string): boolean {
  if (from === to) return true;
  const next = new Map<string, string[]>();
  for (const edge of edges) {
    const list = next.get(edge.taskId) ?? [];
    list.push(edge.dependsOnTaskId);
    next.set(edge.taskId, list);
  }
  // Does `to` (transitively) wait for `from`?
  const seen = new Set<string>();
  const stack = [to];
  while (stack.length) {
    const current = stack.pop()!;
    if (current === from) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    stack.push(...(next.get(current) ?? []));
  }
  return false;
}

export class TaskDependencyService {
  /** Whether the task has an edge that is not met — the trigger gate. */
  static async isWaiting(taskId: string): Promise<boolean> {
    const open = await AgentTaskDependency.count({ where: { taskId, satisfiedAt: null } });
    return open > 0;
  }

  /**
   * Validate inputs into edges of `projectId`, without writing anything — so a task can be created
   * together with its edges, and a bad reference is a 400 before the task exists.
   */
  static async resolve(
    projectId: string,
    inputs: unknown,
  ): Promise<Array<{ dependsOnTaskId: string; condition: TaskDependencyCondition; note: string | null }>> {
    if (inputs === undefined || inputs === null) return [];
    if (!Array.isArray(inputs)) {
      throw new TaskDependencyError(400, 'waitsFor must be an array of {taskId | approvalId, condition?, note?}');
    }
    if (inputs.length > MAX_EDGES_PER_TASK) {
      throw new TaskDependencyError(400, `a task may wait for at most ${MAX_EDGES_PER_TASK} others`);
    }
    const out = new Map<string, { dependsOnTaskId: string; condition: TaskDependencyCondition; note: string | null }>();
    for (const raw of inputs) {
      const input = (typeof raw === 'string' ? { taskId: raw } : raw) as DependencyInput;
      if (!input || typeof input !== 'object') throw new TaskDependencyError(400, 'waitsFor items must be objects');
      let awaitedId = typeof input.taskId === 'string' ? input.taskId.trim() : '';
      let condition = normalizeCondition(input.condition);
      if (!awaitedId && typeof input.approvalId === 'string' && input.approvalId.trim()) {
        const approval = await AgentApprovalRequest.findByPk(input.approvalId.trim());
        if (!approval || approval.projectId !== projectId || !approval.taskId) {
          throw new TaskDependencyError(404, `approval ${input.approvalId} not found in this project`);
        }
        awaitedId = approval.taskId;
        // «Wait for the board» means «wait for the answer» unless the caller asked for a «да».
        if (input.condition === undefined) condition = 'done';
      }
      if (!awaitedId) throw new TaskDependencyError(400, 'each waitsFor item needs taskId or approvalId');
      const awaited = await AgentTask.findByPk(awaitedId);
      // Another project's task answers exactly like a missing one.
      if (!awaited || awaited.projectId !== projectId) {
        throw new TaskDependencyError(404, `task ${awaitedId} not found in this project`);
      }
      const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim().slice(0, 1000) : null;
      out.set(awaited.id, { dependsOnTaskId: awaited.id, condition, note });
    }
    return [...out.values()];
  }

  /**
   * Make `taskId` wait for more. An edge that already exists has its condition and note updated
   * (and is judged again). Refuses edges that would close a cycle. Judges immediately: waiting for
   * something already done is met at once.
   */
  static async add(taskId: string, inputs: unknown, actor: { name: string }): Promise<DependencyView[]> {
    const task = await AgentTask.findByPk(taskId);
    if (!task) throw new TaskDependencyError(404, 'Task not found');
    const edges = await this.resolve(task.projectId, inputs);
    if (!edges.length) throw new TaskDependencyError(400, 'nothing to wait for');
    await this.write(task, edges, actor);
    await this.evaluateTask(task.id);
    return (await this.list(task.id)).waitsFor;
  }

  /** Insert already-resolved edges. Used by `add` and by task creation (inside its transaction). */
  static async write(
    task: AgentTask,
    edges: Array<{ dependsOnTaskId: string; condition: TaskDependencyCondition; note: string | null }>,
    actor: { name: string },
    options: { transaction?: unknown; announce?: boolean } = {},
  ): Promise<void> {
    const transaction = options.transaction as any;
    // Whether the task waited before this write: adding an edge to something already done must not
    // *start* a task that was not waiting — only a task that waited is released.
    const wasWaiting = (await AgentTaskDependency.count({ where: { taskId: task.id, satisfiedAt: null }, transaction })) > 0;
    const projectEdges = await AgentTaskDependency.findAll({
      where: { projectId: task.projectId },
      attributes: ['taskId', 'dependsOnTaskId'],
      transaction,
    });
    const graph = projectEdges.map((edge) => ({ taskId: edge.taskId, dependsOnTaskId: edge.dependsOnTaskId }));
    const existing = await AgentTaskDependency.count({ where: { taskId: task.id }, transaction });
    if (existing + edges.length > MAX_EDGES_PER_TASK) {
      throw new TaskDependencyError(400, `a task may wait for at most ${MAX_EDGES_PER_TASK} others`);
    }
    const lines: string[] = [];
    for (const edge of edges) {
      if (wouldCycle(graph, task.id, edge.dependsOnTaskId)) {
        throw new TaskDependencyError(
          409,
          edge.dependsOnTaskId === task.id
            ? 'a task cannot wait for itself'
            : `cycle: task ${edge.dependsOnTaskId} already waits (directly or through others) for ${task.id}`,
        );
      }
      graph.push({ taskId: task.id, dependsOnTaskId: edge.dependsOnTaskId });
      const found = await AgentTaskDependency.findOne({
        where: { taskId: task.id, dependsOnTaskId: edge.dependsOnTaskId },
        transaction,
      });
      if (found) {
        await found.update({
          condition: edge.condition,
          note: edge.note ?? found.note,
          // Re-judged from scratch under the new condition; the release latch re-arms.
          satisfiedAt: null,
          blockedAt: null,
          blockedReason: null,
          releasedAt: null,
        }, { transaction });
      } else {
        await AgentTaskDependency.create({
          projectId: task.projectId,
          taskId: task.id,
          dependsOnTaskId: edge.dependsOnTaskId,
          condition: edge.condition,
          note: edge.note,
          createdByName: actor.name,
        } as any, { transaction });
        // A new edge re-arms the latch of the others too: the task waits again as a whole.
        await AgentTaskDependency.update(
          { releasedAt: null },
          { where: { taskId: task.id }, transaction },
        );
      }
      const awaited = await AgentTask.findByPk(edge.dependsOnTaskId, { transaction });
      // Judged at once, in the same transaction: an edge to something already done is met before
      // anybody can see the task, so the `created` trigger and a release can never both start it.
      const approval = awaited
        ? await AgentApprovalRequest.findOne({ where: { taskId: awaited.id }, order: [['createdAt', 'DESC']], transaction })
        : null;
      const verdict = judgeDependency(edge.condition, awaited, approval ? String(approval.status) : null);
      if (verdict.state !== 'waiting') {
        await AgentTaskDependency.update(
          verdict.state === 'met'
            ? { satisfiedAt: new Date(), blockedAt: null, blockedReason: null }
            : { blockedAt: new Date(), blockedReason: verdict.reason },
          { where: { taskId: task.id, dependsOnTaskId: edge.dependsOnTaskId }, transaction },
        );
      }
      lines.push(`- «${short(awaited?.title ?? edge.dependsOnTaskId)}» (${edge.dependsOnTaskId.slice(0, 8)}), условие: ${edge.condition}${edge.note ? ` — ${edge.note}` : ''}`);
    }
    const unmet = await AgentTaskDependency.count({ where: { taskId: task.id, satisfiedAt: null }, transaction });
    if (unmet === 0 && !wasWaiting) {
      // Nothing to wait for after all, and nothing was waiting before: latch quietly — the task
      // starts (or not) exactly as it would have without these edges.
      await AgentTaskDependency.update({ releasedAt: new Date() }, { where: { taskId: task.id, releasedAt: null }, transaction });
    }
    if (options.announce !== false) {
      await this.note(task.id, actor.name, `Ждёт:\n${lines.join('\n')}`, { transaction });
    }
  }

  /** Stop waiting for one task (or for everything when `dependsOnTaskId` is omitted). */
  static async remove(taskId: string, dependsOnTaskId: string | null, actor: { name: string }): Promise<DependencyView[]> {
    const task = await AgentTask.findByPk(taskId);
    if (!task) throw new TaskDependencyError(404, 'Task not found');
    const where: Record<string, unknown> = { taskId };
    if (dependsOnTaskId) where.dependsOnTaskId = dependsOnTaskId;
    const edges = await AgentTaskDependency.findAll({ where });
    if (!edges.length) throw new TaskDependencyError(404, 'no such dependency');
    const titles = await AgentTask.findAll({ where: { id: edges.map((edge) => edge.dependsOnTaskId) } });
    const byId = new Map(titles.map((item) => [item.id, item.title]));
    await AgentTaskDependency.destroy({ where });
    await this.note(
      taskId,
      actor.name,
      `Больше не ждёт:\n${edges.map((edge) => `- «${short(byId.get(edge.dependsOnTaskId) ?? edge.dependsOnTaskId)}»`).join('\n')}`,
    );
    const left = await AgentTaskDependency.count({ where: { taskId } });
    if (left > 0) {
      await this.evaluateTask(taskId);
    } else if (task.status === 'new') {
      // Nothing left to wait for. The edges that were removed were not met, so nobody released the
      // task: say «можно начинать» now, or it would sit in `new` until somebody pokes it.
      const unmet = edges.some((edge) => !edge.satisfiedAt);
      const released = edges.some((edge) => edge.releasedAt);
      if (unmet && !released) await this.release(task, []);
    }
    return (await this.list(taskId)).waitsFor;
  }

  /** Both directions of one task: what it waits for, and who waits for it. */
  static async list(taskId: string): Promise<{ waitsFor: DependencyView[]; waitedBy: DependencyView[] }> {
    const [out, incoming] = await Promise.all([
      AgentTaskDependency.findAll({ where: { taskId }, order: [['createdAt', 'ASC']] }),
      AgentTaskDependency.findAll({ where: { dependsOnTaskId: taskId }, order: [['createdAt', 'ASC']] }),
    ]);
    const ids = [...new Set([...out.map((edge) => edge.dependsOnTaskId), ...incoming.map((edge) => edge.taskId)])];
    const tasks = ids.length ? await AgentTask.findAll({ where: { id: ids } }) : [];
    const byId = new Map(tasks.map((item) => [item.id, item]));
    return {
      waitsFor: out.map((edge) => this.view(edge, byId.get(edge.dependsOnTaskId) ?? null)),
      waitedBy: incoming.map((edge) => this.view(edge, byId.get(edge.taskId) ?? null)),
    };
  }

  /**
   * The project's open graph for a planner: every task that still waits or is blocked, with what
   * it waits for, and — for each awaited task — how many tasks it holds up.
   */
  static async overview(projectId: string, options: { includeReleased?: boolean } = {}): Promise<{
    waiting: Array<{ task: DependencyView['other']; state: 'waiting' | 'blocked'; waitsFor: DependencyView[] }>;
    bottlenecks: Array<{ task: DependencyView['other']; holdsUp: number }>;
  }> {
    const where: Record<string, unknown> = { projectId };
    if (!options.includeReleased) where.releasedAt = null;
    const edges = await AgentTaskDependency.findAll({ where, order: [['createdAt', 'ASC']] });
    const ids = [...new Set(edges.flatMap((edge) => [edge.taskId, edge.dependsOnTaskId]))];
    const tasks = ids.length ? await AgentTask.findAll({ where: { id: ids } }) : [];
    const byId = new Map(tasks.map((item) => [item.id, item]));
    const grouped = new Map<string, AgentTaskDependency[]>();
    for (const edge of edges) {
      const list = grouped.get(edge.taskId) ?? [];
      list.push(edge);
      grouped.set(edge.taskId, list);
    }
    const waiting = [...grouped.entries()]
      .filter(([, list]) => list.some((edge) => !edge.satisfiedAt))
      .map(([id, list]) => ({
        task: this.taskBrief(byId.get(id) ?? null),
        state: (list.some((edge) => edge.blockedAt && !edge.satisfiedAt) ? 'blocked' : 'waiting') as 'waiting' | 'blocked',
        waitsFor: list.map((edge) => this.view(edge, byId.get(edge.dependsOnTaskId) ?? null)),
      }));
    const holds = new Map<string, number>();
    for (const edge of edges) {
      if (edge.satisfiedAt) continue;
      holds.set(edge.dependsOnTaskId, (holds.get(edge.dependsOnTaskId) ?? 0) + 1);
    }
    const bottlenecks = [...holds.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([id, holdsUp]) => ({ task: this.taskBrief(byId.get(id) ?? null) ?? { id, title: '(удалена)', status: 'missing', workflowStatus: null, tags: [] }, holdsUp }));
    return { waiting, bottlenecks };
  }

  /**
   * The project's task graph for drawing: nodes and edges of every chain (connected component)
   * that still has an unfinished task — or every chain, with `includeFinished`. Each node carries
   * its depth: 0 for a task that waits for nothing, otherwise one more than the deepest task it
   * waits for, so a layered drawing reads left to right in the order work can happen.
   */
  static async graph(projectId: string, options: { includeFinished?: boolean } = {}): Promise<{
    nodes: Array<NonNullable<DependencyView['other']> & { depth: number; waiting: boolean; blocked: boolean; createdAt: Date | null }>;
    edges: Array<{ id: string; from: string; to: string; state: DependencyView['state']; condition: TaskDependencyCondition; note: string | null; blockedReason: string | null }>;
  }> {
    const all = await AgentTaskDependency.findAll({ where: { projectId }, order: [['createdAt', 'ASC']] });
    const ids = [...new Set(all.flatMap((edge) => [edge.taskId, edge.dependsOnTaskId]))];
    const tasks = ids.length ? await AgentTask.findAll({ where: { id: ids } }) : [];
    const byId = new Map(tasks.map((item) => [item.id, item]));

    // Connected components over the undirected graph.
    const parent = new Map(ids.map((id) => [id, id]));
    const find = (id: string): string => {
      let root = id;
      while (parent.get(root) !== root) root = parent.get(root)!;
      parent.set(id, root);
      return root;
    };
    for (const edge of all) parent.set(find(edge.taskId), find(edge.dependsOnTaskId));
    const openRoots = new Set(
      ids.filter((id) => {
        const task = byId.get(id);
        return task && !CLOSED.has(task.status);
      }).map(find),
    );
    const keep = new Set(ids.filter((id) => options.includeFinished || openRoots.has(find(id))));
    const edges = all.filter((edge) => keep.has(edge.taskId) && keep.has(edge.dependsOnTaskId));

    const waitsFor = new Map<string, string[]>();
    for (const edge of edges) {
      const list = waitsFor.get(edge.taskId) ?? [];
      list.push(edge.dependsOnTaskId);
      waitsFor.set(edge.taskId, list);
    }
    const depth = new Map<string, number>();
    const depthOf = (id: string, guard = new Set<string>()): number => {
      if (depth.has(id)) return depth.get(id)!;
      if (guard.has(id)) return 0; // cycles are refused on write; this only keeps bad data drawable
      guard.add(id);
      const value = Math.max(-1, ...(waitsFor.get(id) ?? []).map((other) => depthOf(other, guard))) + 1;
      depth.set(id, value);
      return value;
    };

    const nodes = [...keep].map((id) => {
      const task = byId.get(id);
      const own = edges.filter((edge) => edge.taskId === id);
      return {
        ...(this.taskBrief(task ?? null) ?? { id, title: '(удалена)', status: 'missing', workflowStatus: null, tags: [] }),
        depth: depthOf(id),
        waiting: own.some((edge) => !edge.satisfiedAt),
        blocked: own.some((edge) => !edge.satisfiedAt && Boolean(edge.blockedAt)),
        createdAt: task?.createdAt ?? null,
      };
    });
    return {
      nodes,
      edges: edges.map((edge) => ({
        id: edge.id,
        from: edge.dependsOnTaskId,
        to: edge.taskId,
        state: stateOf(edge),
        condition: edge.condition,
        note: edge.note ?? null,
        blockedReason: edge.blockedReason ?? null,
      })),
    };
  }

  /** Every task waiting for `awaitedTaskId` is judged again. Called when that task's status moves. */
  static async onTaskChanged(awaitedTaskId: string): Promise<void> {
    const dependents = await AgentTaskDependency.findAll({
      where: { dependsOnTaskId: awaitedTaskId, satisfiedAt: null },
      attributes: ['taskId'],
    });
    for (const taskId of new Set(dependents.map((edge) => edge.taskId))) {
      await this.evaluateTask(taskId);
    }
  }

  /**
   * Judge every unmet edge of one task, and release it when the last one is met.
   * Returns whether this call released it.
   */
  static async evaluateTask(taskId: string): Promise<boolean> {
    const edges = await AgentTaskDependency.findAll({ where: { taskId } });
    if (!edges.length) return false;
    const unmet = edges.filter((edge) => !edge.satisfiedAt);
    const awaitedTasks = unmet.length
      ? await AgentTask.findAll({ where: { id: unmet.map((edge) => edge.dependsOnTaskId) } })
      : [];
    const awaitedById = new Map(awaitedTasks.map((item) => [item.id, item]));
    const approvals = awaitedTasks.length
      ? await AgentApprovalRequest.findAll({
          where: { taskId: awaitedTasks.map((item) => item.id) },
          order: [['createdAt', 'DESC']],
        })
      : [];
    const approvalByTask = new Map<string, string>();
    for (const approval of approvals) {
      if (approval.taskId && !approvalByTask.has(approval.taskId)) approvalByTask.set(approval.taskId, String(approval.status));
    }

    const now = new Date();
    const blockedReasons: string[] = [];
    const waitingTitles: string[] = [];
    for (const edge of unmet) {
      const awaited = awaitedById.get(edge.dependsOnTaskId) ?? null;
      const verdict = judgeDependency(edge.condition, awaited, approvalByTask.get(edge.dependsOnTaskId) ?? null);
      if (verdict.state === 'met') {
        await edge.update({ satisfiedAt: now, blockedAt: null, blockedReason: null });
      } else if (verdict.state === 'blocked') {
        blockedReasons.push(verdict.reason);
        if (edge.blockedReason !== verdict.reason) {
          await edge.update({ blockedAt: now, blockedReason: verdict.reason });
        }
      } else {
        waitingTitles.push(`«${short(awaited?.title ?? edge.dependsOnTaskId, 50)}»${awaited?.status === 'failed' ? ' (упала)' : ''}`);
        if (edge.blockedAt) await edge.update({ blockedAt: null, blockedReason: null });
      }
    }

    const task = await AgentTask.findByPk(taskId);
    if (!task) return false;
    if (blockedReasons.length || waitingTitles.length) {
      if (task.status === 'new') {
        const status = blockedReasons.length
          ? `Заблокирована: ${blockedReasons.join('; ')} — нужен директор`
          : `Ждёт: ${waitingTitles.join(', ')}`;
        const text = status.slice(0, 250);
        if (task.workflowStatus !== text) await task.update({ workflowStatus: text, workflowStatusAt: now });
      }
      return false;
    }

    // All met. The latch: only the call whose UPDATE flips `releasedAt` emits.
    const [flipped] = await AgentTaskDependency.update(
      { releasedAt: now },
      { where: { taskId, releasedAt: null } },
    );
    if (!flipped) return false;
    await this.release(task, edges.map((edge) => ({ dependsOnTaskId: edge.dependsOnTaskId, condition: edge.condition })));
    return true;
  }

  /** Re-judge every task that has not been released yet. The safety net for bulk status writes. */
  static async sweep(): Promise<number> {
    const pending = await AgentTaskDependency.findAll({
      where: { releasedAt: null },
      attributes: ['taskId'],
    });
    let released = 0;
    for (const taskId of new Set(pending.map((edge) => edge.taskId))) {
      try {
        if (await this.evaluateTask(taskId)) released += 1;
      } catch (error) {
        console.error(`[agentiz] dependency check of task ${taskId} failed`, error);
      }
    }
    return released;
  }

  static start(): void {
    const holder = globalThis as unknown as Record<symbol, NodeJS.Timeout | undefined>;
    if (holder[TIMER_KEY]) return;
    holder[TIMER_KEY] = setInterval(() => {
      this.sweep().catch((error) => console.error('[agentiz] task dependency sweep failed', error));
    }, SWEEP_MS);
    holder[TIMER_KEY]!.unref?.();
  }

  static stop(): void {
    const holder = globalThis as unknown as Record<symbol, NodeJS.Timeout | undefined>;
    if (holder[TIMER_KEY]) clearInterval(holder[TIMER_KEY]);
    holder[TIMER_KEY] = undefined;
  }

  private static async release(
    task: AgentTask,
    edges: Array<{ dependsOnTaskId: string; condition: TaskDependencyCondition }>,
  ): Promise<void> {
    const conditionOf = new Map(edges.map((edge) => [edge.dependsOnTaskId, edge.condition]));
    const awaited = edges.length ? await AgentTask.findAll({ where: { id: [...conditionOf.keys()] } }) : [];
    if (task.status !== 'new') {
      // Started by hand meanwhile, or closed: nothing to start. The latch stays set.
      console.info(`[agentiz] task ${task.id} has everything it waited for, but is ${task.status}; not starting it`);
      return;
    }
    const names = awaited.map((item) => `«${short(item.title, 50)}»`);
    const text = (names.length ? `Дождалась: ${names.join(', ')}` : 'Больше ничего не ждёт').slice(0, 250);
    await task.update({ workflowStatus: text, workflowStatusAt: new Date() });
    await this.note(task.id, 'system', `${text}. Задача запускается.`);
    const payload: AgentizTaskReleasedPayload = {
      ...taskEventPayload(task),
      waitedFor: awaited.map((item) => ({
        taskId: item.id,
        title: item.title,
        status: item.status,
        condition: conditionOf.get(item.id) ?? 'done',
      })),
    };
    emitAgentizEvent(AGENTIZ_TASK_RELEASED, payload);
  }

  /** A silent system line in the thread: visible to people and agents, wakes no comment trigger. */
  private static async note(taskId: string, authorName: string, body: string, options: { transaction?: any } = {}) {
    await AgentTaskComment.create({
      taskId,
      authorKind: 'system',
      authorName,
      authorId: null,
      runId: null,
      body,
      externalId: null,
      externalUrl: null,
      meta: { kind: 'task.dependencies', silent: true },
    } as any, { transaction: options.transaction }).catch((error) => {
      console.error(`[agentiz] could not note dependency change on task ${taskId}`, error);
    });
  }

  private static taskBrief(task: AgentTask | null): DependencyView['other'] {
    if (!task) return null;
    return {
      id: task.id,
      title: task.title,
      status: task.status,
      workflowStatus: task.workflowStatus ?? null,
      tags: task.tags ?? [],
    };
  }

  private static view(edge: AgentTaskDependency, other: AgentTask | null): DependencyView {
    return {
      id: edge.id,
      taskId: edge.taskId,
      dependsOnTaskId: edge.dependsOnTaskId,
      condition: edge.condition,
      state: stateOf(edge),
      note: edge.note ?? null,
      createdByName: edge.createdByName ?? null,
      satisfiedAt: edge.satisfiedAt ?? null,
      blockedAt: edge.blockedAt ?? null,
      blockedReason: edge.blockedReason ?? null,
      releasedAt: edge.releasedAt ?? null,
      createdAt: edge.createdAt,
      other: this.taskBrief(other),
    };
  }
}

const TIMER_KEY = Symbol.for('agentiz.taskDependencies.timer');
