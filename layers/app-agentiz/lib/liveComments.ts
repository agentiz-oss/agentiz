/**
 * «Мягкие правки»: a remark written into a task's thread while a run is working on it reaches
 * that run instead of being lost or restarting the work.
 *
 * Without this, a run sees the thread frozen at queue time (`conversationForRun`), and the
 * comment trigger of a flow that already drives the task drops the event (`skipIfFlowActive`) —
 * so a correction written mid-run was either silently lost or, once the flow ended, started the
 * whole task over. Two halves close that:
 *
 * 1. **Delivery to the live run** (opt-in per pipeline, `spec.liveComments: true`). The worker
 *    asks `pendingForRun` between agent turns and at every stage start, hands the remarks to the
 *    agent in the *same* conversation ("учти, не начинай заново") and acknowledges them with
 *    `markDelivered`. The acknowledgement is recorded on the comment (`meta.liveDelivery`) and said
 *    out loud in the thread as a system note, so a person sees the remark was taken, not just read.
 *
 * 2. **No remark is lost.** A comment the trigger skipped because a flow held the task is marked
 *    `meta.deferredByFlow`; when that flow releases the task (`runStore.releaseTask`),
 *    `reemitDeferred` raises `agentiz.task.commented` again for whatever is still undelivered — one
 *    round "поправь вот это", not one per comment, and not a restart from scratch.
 */
import { Op } from 'sequelize';
import { AgentRun } from '../models/AgentRun';
import { AgentTask } from '../models/AgentTask';
import { AgentTaskComment } from '../models/AgentTaskComment';
import type { PipelineSpecDef } from '../types/agentiz';
import { AGENTIZ_TASK_COMMENTED, emitAgentizEvent, taskEventPayload } from './workflow/events';

export interface LiveCommentView {
  id: string;
  authorKind: string;
  authorName: string | null;
  body: string;
  createdAt: string;
}

export interface LiveDelivery {
  runId: string;
  stageExecutionId: string | null;
  role: string | null;
  at: string;
}

type CommentMeta = Record<string, unknown> & {
  silent?: boolean;
  liveDelivery?: LiveDelivery;
  deferredByFlow?: string;
  kind?: string;
};

export function liveCommentsEnabled(spec: PipelineSpecDef | null | undefined): boolean {
  return (spec as { liveComments?: unknown } | null | undefined)?.liveComments === true;
}

function metaOf(comment: AgentTaskComment): CommentMeta {
  const meta = comment.meta;
  return meta && typeof meta === 'object' && !Array.isArray(meta) ? { ...(meta as CommentMeta) } : {};
}

/**
 * A remark somebody wrote to steer the work: a person's or another agent's comment, not a run's
 * own report (`runId` set), not a system note and not a silent bookkeeping entry (request answers
 * are delivered through their own channel).
 */
function isRemark(comment: AgentTaskComment): boolean {
  if (comment.runId) return false;
  if (comment.authorKind !== 'human' && comment.authorKind !== 'agent') return false;
  const meta = metaOf(comment);
  if (meta.silent === true) return false;
  return true;
}

function view(comment: AgentTaskComment): LiveCommentView {
  return {
    id: comment.id,
    authorKind: comment.authorKind,
    authorName: comment.authorName ?? null,
    body: comment.body,
    createdAt: new Date(comment.externalCreatedAt ?? comment.createdAt).toISOString(),
  };
}

/** Ids of the messages the run already got in its frozen snapshot. */
function snapshotMessageIds(snapshot: Record<string, unknown> | null | undefined): Set<string> {
  const conversation = snapshot?.conversation as { messages?: Array<{ id?: unknown }> } | undefined;
  return new Set((conversation?.messages ?? []).map((message) => String(message.id ?? '')).filter(Boolean));
}

/**
 * Remarks the live run has not seen yet: written after its snapshot was frozen, not yet delivered
 * to this run. Oldest first.
 */
export async function pendingForRun(
  run: AgentRun,
  snapshot: Record<string, unknown> | null | undefined,
): Promise<LiveCommentView[]> {
  if (!liveCommentsEnabled(run.pipelineSnapshot)) return [];
  const seen = snapshotMessageIds(snapshot);
  const comments = await AgentTaskComment.findAll({
    where: { taskId: run.taskId, createdAt: { [Op.gte]: run.createdAt } },
    order: [['createdAt', 'ASC']],
  });
  return comments
    .filter((comment) => !seen.has(comment.id))
    .filter(isRemark)
    .filter((comment) => metaOf(comment).liveDelivery?.runId !== run.id)
    .map(view);
}

/**
 * Records that the remarks reached the run. Only ids that are really pending for this run are
 * accepted — the worker cannot mark somebody else's comment, or a run report, as delivered.
 */
export async function markDelivered(
  run: AgentRun,
  snapshot: Record<string, unknown> | null | undefined,
  ids: string[],
  stage: { stageExecutionId?: string | null; role?: string | null },
): Promise<LiveCommentView[]> {
  const wanted = new Set(ids.map(String));
  const pending = (await pendingForRun(run, snapshot)).filter((comment) => wanted.has(comment.id));
  if (!pending.length) return [];
  const at = new Date().toISOString();
  const delivery: LiveDelivery = {
    runId: run.id,
    stageExecutionId: stage.stageExecutionId ?? null,
    role: stage.role ?? null,
    at,
  };
  const rows = await AgentTaskComment.findAll({ where: { id: { [Op.in]: pending.map((item) => item.id) } } });
  for (const row of rows) {
    const meta = metaOf(row);
    delete meta.deferredByFlow;
    await row.update({ meta: { ...meta, liveDelivery: delivery } } as any);
  }
  // Said in the thread, as a system note tied to the run: `runId` set keeps every comment trigger
  // from reacting to it, so the note cannot start a round of its own.
  const who = stage.role ? ` (этап «${stage.role}»)` : '';
  await AgentTaskComment.create({
    taskId: run.taskId,
    authorKind: 'system',
    authorName: 'system',
    authorId: null,
    runId: run.id,
    body: pending.length === 1
      ? `Правка доставлена в идущий запуск${who}: агент учитывает её, не начиная работу заново.`
      : `Правки (${pending.length}) доставлены в идущий запуск${who}: агент учитывает их, не начиная работу заново.`,
    origin: 'local',
    externalId: null,
    externalUrl: null,
    externalCreatedAt: null,
    meta: { kind: 'live.delivered', silent: true, commentIds: pending.map((item) => item.id), runId: run.id },
  } as any);
  return pending;
}

/** The comment trigger skipped this remark because a flow held the task: remember it. */
export async function markDeferred(commentId: string, flowRunId: string): Promise<void> {
  const row = await AgentTaskComment.findByPk(commentId);
  if (!row || !isRemark(row)) return;
  const meta = metaOf(row);
  if (meta.liveDelivery) return;
  await row.update({ meta: { ...meta, deferredByFlow: flowRunId } } as any);
}

/**
 * The flow let go of the task: remarks it skipped and its runs never took are raised again, as one
 * round. The newest one carries the event (it becomes the run's current instruction); the older
 * ones are in the thread the run reads anyway.
 */
export async function reemitDeferred(taskId: string): Promise<string | null> {
  const [comments, latestRun] = await Promise.all([
    AgentTaskComment.findAll({ where: { taskId }, order: [['createdAt', 'ASC']] }),
    AgentRun.findOne({ where: { taskId }, order: [['createdAt', 'DESC']] }),
  ]);
  // A run created after the remark had it in its frozen thread already (`conversationForRun`
  // takes every comment up to the run's creation), so it is not "lost" — e.g. a review round the
  // graph started by itself right after releasing the task.
  const seenUntil = latestRun ? new Date(latestRun.createdAt).getTime() : 0;
  const all = comments.filter((comment) => Boolean(metaOf(comment).deferredByFlow));
  const waiting = all.filter((comment) => {
    const meta = metaOf(comment);
    return !meta.liveDelivery && isRemark(comment) && new Date(comment.createdAt).getTime() > seenUntil;
  });
  for (const row of all.filter((comment) => !waiting.includes(comment))) {
    const meta = metaOf(row);
    delete meta.deferredByFlow;
    await row.update({ meta } as any);
  }
  if (!waiting.length) return null;
  for (const row of waiting) {
    const meta = metaOf(row);
    delete meta.deferredByFlow;
    await row.update({ meta } as any);
  }
  const task = await AgentTask.findByPk(taskId);
  if (!task) return null;
  const last = waiting[waiting.length - 1];
  const body = waiting.length === 1
    ? last.body
    : waiting.map((comment, index) => `${index + 1}. ${comment.body}`).join('\n\n');
  emitAgentizEvent(AGENTIZ_TASK_COMMENTED, {
    ...taskEventPayload(task),
    commentId: last.id,
    authorKind: last.authorKind,
    authorName: last.authorName,
    origin: last.origin,
    runId: null,
    body,
    silent: false,
    deferred: true,
  });
  return last.id;
}
