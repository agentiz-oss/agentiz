import { Op } from 'sequelize';
import {
  AgentApprovalRequest,
  type AgentApprovalAnswerKind,
  type AgentApprovalLink,
  type AgentApprovalOption,
  type AgentApprovalStatus,
} from '../models/AgentApprovalRequest';
import { AgentProject } from '../models/AgentProject';
import { AgentRun } from '../models/AgentRun';
import { AgentTask } from '../models/AgentTask';
import { AgentTaskAttachment } from '../models/AgentTaskAttachment';
import { AgentTaskComment } from '../models/AgentTaskComment';
import { ensureAttachmentBytes } from '../lib/workerFiles';
import { speechToText } from '../lib/speechToText';
import { notifyApprovalDecided } from '../lib/approvalListeners';
import { assertCan, type AccessActor } from '../lib/access/projectAccess';
import { PROJECT_TOKENS } from '../lib/access/tokens';
import { completeApprovalWait } from '../lib/workflow/engineBridge';
import { ActivityService } from './ActivityService';

/**
 * "Человек должен решить" — creating the request, deciding it, and closing it when the flow that
 * opened it goes away. One service, because all three touch the same two invariants:
 *
 * 1. **A waiting node has at most one pending request.** The engine may dispatch the same node
 *    twice (a rebind on startup, a retried transition), and two rows would mean two rows in
 *    somebody's inbox for one decision. `request()` is therefore find-or-create on
 *    `(workflowRunId, nodeId)` while pending.
 * 2. **The row is decided before the graph is told.** Completing the external node runs the rest
 *    of the graph synchronously — including the node that writes the remark into the task thread,
 *    which is what starts the next round. A row still `pending` at that moment would be a request
 *    a person can decide twice.
 *
 * Right to decide is a **project token**, resolved here and nowhere else: `assertCan(actor,
 * projectId, request.assigneeToken)`. `checkPermission` cannot answer it — role groups are
 * deliberately absent from `user.groups` — and the access graph answers a different question
 * ("which rows are visible"), inside adminizer, handing nothing back out.
 */

/** Carries the HTTP status a route should answer with, like ProjectAccessError does. */
export class ApprovalError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export interface ApprovalRequestInput {
  projectId: string;
  taskId?: string | null;
  workflowRunId?: string | null;
  nodeId?: string | null;
  runId?: string | null;
  assigneeUserId?: number | null;
  /** Defaults to `agentiz-approval-decide`; any project token is accepted. */
  assigneeToken?: string | null;
  title: string;
  message?: string | null;
  links?: AgentApprovalLink[] | null;
  /** A structured request — see AgentApprovalRequest. All optional; absent ⇒ a plain approval. */
  category?: string | null;
  askedBy?: string | null;
  question?: string | null;
  /** The short retelling of `question`; see `AgentApprovalRequest.summary`. */
  summary?: string | null;
  options?: unknown;
  answerKinds?: unknown;
  requestedByRunId?: string | null;
}

export interface ApprovalDecisionInput {
  approvalId: string;
  actor: AccessActor;
  decision: 'approved' | 'rejected';
  comment?: string | null;
  /** The picked option's key (a structured request). */
  option?: string | null;
  /** Attachments of the request's task sent with the answer (uploaded beforehand). */
  attachmentIds?: string[] | null;
}

/** Tag every task opened by `POST /requests` carries; its answer closes the task. */
export const HUMAN_REQUEST_TAG = 'human:request';

/**
 * The ceiling of a request's short retelling (`summary`): what the inbox shows first must be
 * readable on a phone screen; the whole question stays in `question`.
 */
export const REQUEST_SUMMARY_MAX = 2000;

const ANSWER_KINDS: readonly AgentApprovalAnswerKind[] = ['text', 'files', 'voice'];
const MAX_OPTIONS = 8;

/**
 * Options are agent/operator input. Accepts `[{key,label,hint?,recommended?}]`, bare strings, or
 * one string of `key|label` items separated by commas or newlines (a node config cannot hold an
 * array — see AGENTS.md on list-shaped configs). Keys are made unique; at most one recommended.
 */
export function normalizeOptions(value: unknown): AgentApprovalOption[] | null {
  const raw: unknown[] = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/\n|,/).map((item) => item.trim()).filter(Boolean)
      : [];
  const seen = new Set<string>();
  let recommended = false;
  const options: AgentApprovalOption[] = [];
  for (const item of raw) {
    let key = '';
    let label = '';
    let hint: string | undefined;
    let isRecommended = false;
    if (typeof item === 'string') {
      const star = item.endsWith('*');
      const text = star ? item.slice(0, -1).trim() : item;
      const [first, ...rest] = text.split('|');
      label = (rest.length ? rest.join('|') : first).trim();
      key = (rest.length ? first : first).trim();
      isRecommended = star;
    } else if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      label = String(record.label ?? record.key ?? '').trim();
      key = String(record.key ?? record.label ?? '').trim();
      hint = typeof record.hint === 'string' && record.hint.trim() ? record.hint.trim().slice(0, 300) : undefined;
      isRecommended = record.recommended === true;
    }
    if (!label) continue;
    key = (key || label).slice(0, 60);
    if (seen.has(key)) continue;
    seen.add(key);
    const option: AgentApprovalOption = { key, label: label.slice(0, 120) };
    if (hint) option.hint = hint;
    if (isRecommended && !recommended) {
      option.recommended = true;
      recommended = true;
    }
    options.push(option);
    if (options.length >= MAX_OPTIONS) break;
  }
  return options.length ? options : null;
}

export function normalizeAnswerKinds(value: unknown): AgentApprovalAnswerKind[] | null {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const kinds = ANSWER_KINDS.filter((kind) => raw.some((item) => String(item).trim() === kind));
  return kinds.length ? kinds : null;
}

/** Whether a request carries any of the structured fields — the old rows answer false. */
export function isStructuredRequest(approval: Pick<AgentApprovalRequest, 'question' | 'options' | 'answerKinds' | 'requestedByRunId'>): boolean {
  return Boolean(approval.question || approval.options?.length || approval.answerKinds?.length || approval.requestedByRunId);
}

function actorName(actor: AccessActor): string | null {
  if (!actor || typeof actor !== 'object') return null;
  for (const key of ['fullName', 'login', 'name', 'email']) {
    const value = actor[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/** A phone sends a bare user id; the thread should still say who answered. */
async function userName(userId: number | null): Promise<string | null> {
  const sequelize = AgentApprovalRequest.sequelize;
  if (userId === null || !sequelize?.isDefined('UserAP')) return null;
  const row = await sequelize.model('UserAP').findByPk(userId).catch((): null => null);
  const user = row?.get({ plain: true }) as Record<string, unknown> | undefined;
  const name = user?.fullName ?? user?.login;
  return typeof name === 'string' && name.trim() ? name.trim() : null;
}

const AUDIO_EXTENSIONS = /\.(ogg|oga|opus|mp3|m4a|aac|wav|webm|flac|amr|3gp)$/i;

function isAudio(attachment: AgentTaskAttachment): boolean {
  return (attachment.mimeType ?? '').startsWith('audio/') || AUDIO_EXTENSIONS.test(attachment.fileName);
}

/**
 * Text of every voice file in the answer. Never throws: a provider that is absent or failing
 * leaves the file attached and says so in the text, because the person's answer must not be lost
 * to a transcription service being down.
 */
async function transcribeVoices(attachments: AgentTaskAttachment[]): Promise<string[]> {
  const voices = attachments.filter(isAudio);
  if (!voices.length) return [];
  const provider = speechToText();
  const { readFile } = await import('fs/promises');
  const texts: string[] = [];
  for (const voice of voices) {
    if (!provider) {
      texts.push(`🎤 ${voice.fileName}: расшифровка не настроена — слушать файл`);
      continue;
    }
    try {
      const text = await provider.transcribe(await readFile(await ensureAttachmentBytes(voice)), voice.fileName);
      texts.push(text ? `🎤 ${text}` : `🎤 ${voice.fileName}: в записи не распознано слов`);
    } catch (error) {
      texts.push(`🎤 ${voice.fileName}: не удалось расшифровать (${(error as Error).message.slice(0, 200)})`);
    }
  }
  return texts;
}

/** Links are operator input (a node's config, an MCP call); keep only what is renderable. */
function sanitizeLinks(links: unknown): AgentApprovalLink[] | null {
  if (!Array.isArray(links)) return null;
  const kept = links
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const url = String((item as Record<string, unknown>).url ?? '').trim();
      if (!url) return null;
      const label = String((item as Record<string, unknown>).label ?? '').trim() || url;
      return { label: label.slice(0, 120), url: url.slice(0, 2000) };
    })
    .filter((item): item is AgentApprovalLink => item !== null);
  return kept.length > 0 ? kept.slice(0, 10) : null;
}

export class ApprovalService {
  /**
   * Open a request, or hand back the one this node already has open.
   *
   * The activity is recorded only for a genuinely new row — a re-dispatch must not notify twice —
   * and it is addressed by the request's own token, so the people who cannot decide it are not
   * woken by it.
   */
  static async request(input: ApprovalRequestInput): Promise<{ approval: AgentApprovalRequest; created: boolean }> {
    const project = await AgentProject.findByPk(input.projectId);
    if (!project) throw new ApprovalError(404, `Проект ${input.projectId} не найден`);

    const assigneeToken = (input.assigneeToken || PROJECT_TOKENS.approvalDecide).toLowerCase();

    if (input.workflowRunId && input.nodeId) {
      const existing = await AgentApprovalRequest.findOne({
        where: { workflowRunId: input.workflowRunId, nodeId: input.nodeId, status: 'pending' },
      });
      if (existing) return { approval: existing, created: false };
    }

    const approval = await AgentApprovalRequest.create({
      projectId: project.id,
      taskId: input.taskId ?? null,
      workflowRunId: input.workflowRunId ?? null,
      nodeId: input.nodeId ?? null,
      runId: input.runId ?? null,
      assigneeUserId: input.assigneeUserId ?? null,
      assigneeToken,
      title: String(input.title || 'Требуется решение').slice(0, 250),
      message: input.message ?? null,
      links: sanitizeLinks(input.links),
      status: 'pending',
      category: input.category?.trim().slice(0, 80) || null,
      askedBy: input.askedBy?.trim().slice(0, 120) || null,
      question: input.question?.trim() || null,
      summary: input.summary?.trim().slice(0, REQUEST_SUMMARY_MAX) || null,
      options: normalizeOptions(input.options),
      answerKinds: normalizeAnswerKinds(input.answerKinds),
      requestedByRunId: input.requestedByRunId ?? null,
    });

    await ActivityService.record({
      type: 'approval.requested',
      projectId: approval.projectId,
      taskId: approval.taskId,
      runId: approval.runId,
      title: approval.title,
      body: approval.message ?? 'Откройте задачу и примите решение.',
      data: { approvalId: approval.id, links: approval.links ?? [], assigneeUserId: approval.assigneeUserId },
      // The decision reaches only the people who may make it. Everybody else learns about it from
      // the feed, which is written regardless of any policy or addressing.
      recipientToken: assigneeToken,
    });

    return { approval, created: true };
  }

  /**
   * The person's answer. Refuses anything already decided with 409 — a second tap on a stale
   * screen must not re-open a graph that has moved on.
   */
  static async decide(input: ApprovalDecisionInput): Promise<AgentApprovalRequest> {
    const approval = await AgentApprovalRequest.findByPk(input.approvalId);
    if (!approval) throw new ApprovalError(404, 'Заявка не найдена');
    await assertCan(input.actor, approval.projectId, approval.assigneeToken);
    if (approval.status !== 'pending') {
      throw new ApprovalError(409, `Заявка уже в статусе "${approval.status}"`);
    }

    const typed = typeof input.comment === 'string' ? input.comment.trim() : '';

    // A picked option must be one of the offered ones. An approval without a pick on a request
    // that has options (an app build that predates them) takes the asker's recommendation.
    const options = approval.options ?? [];
    let option: { key: string; label: string } | null = null;
    if (input.option) {
      if (input.decision !== 'approved') throw new ApprovalError(400, 'Вариант выбирается только при ответе, не при отказе');
      option = options.find((item) => item.key === input.option) ?? null;
      if (!option) throw new ApprovalError(400, `Варианта «${input.option}» в заявке нет`);
    } else if (input.decision === 'approved' && options.length) {
      option = options.find((item) => item.recommended) ?? null;
    }

    // Attachments are uploaded to the request's task first (the ordinary attachment endpoint),
    // then named here. Anything not on that task is refused rather than silently dropped.
    const attachmentIds = [...new Set((input.attachmentIds ?? []).map(String).filter(Boolean))];
    let attachments: AgentTaskAttachment[] = [];
    if (attachmentIds.length) {
      if (!approval.taskId) throw new ApprovalError(400, 'У заявки нет задачи — файлы приложить некуда');
      attachments = await AgentTaskAttachment.findAll({ where: { id: { [Op.in]: attachmentIds }, taskId: approval.taskId } });
      if (attachments.length !== attachmentIds.length) throw new ApprovalError(400, 'Часть файлов не принадлежит задаче этой заявки');
    }
    const voiceTexts = await transcribeVoices(attachments);
    const comment = [typed, ...voiceTexts].filter(Boolean).join('\n\n');

    // A rejection without a reason is the one thing this whole loop exists to avoid: the text is
    // what the agent receives as its next instruction, and "отклонено" alone sends it to redo the
    // task from scratch.
    if (input.decision === 'rejected' && comment.length === 0) {
      throw new ApprovalError(400, 'Причина отказа обязательна — этот текст получит агент');
    }

    const decidedByUserId = actorUserId(input.actor);
    await approval.update({
      status: input.decision,
      decidedByUserId,
      decidedAt: new Date(),
      decisionComment: comment || null,
      answerOption: option?.key ?? null,
      answerAttachmentIds: attachments.length ? attachments.map((item) => item.id) : null,
    });

    // A layer that opened the request for its own reasons may deliver the answer itself.
    const handled = await notifyApprovalDecided(approval, {
      comment,
      option,
      files: attachments.map((item) => item.fileName),
      answeredBy: actorName(input.actor) ?? await userName(decidedByUserId),
    });
    if (!handled && isStructuredRequest(approval)) await this.writeAnswer(approval, input.actor, option, attachments);

    await ActivityService.record({
      type: 'approval.decided',
      projectId: approval.projectId,
      taskId: approval.taskId,
      runId: approval.runId,
      title: input.decision === 'approved'
        ? `${option ? `Ответ «${option.label}»` : 'Принято'}: ${approval.title}`
        : `Отклонено: ${approval.title}`,
      body: comment || (input.decision === 'approved' ? 'Работа принята.' : 'Работа отклонена.'),
      data: { approvalId: approval.id, decision: input.decision, ...(option ? { option: option.key } : {}) },
    });

    // Decided first, told second — see the class comment. Best-effort: a workflow that cannot be
    // continued must not undo a decision a person has already made.
    await completeApprovalWait(approval.id, {
      decision: input.decision,
      comment: comment || null,
      decidedByUserId,
      taskId: approval.taskId,
      projectId: approval.projectId,
      runId: approval.runId,
      option: option?.key ?? null,
      optionLabel: option?.label ?? null,
      attachmentIds: attachments.map((item) => item.id),
    });

    // A board:decision filed by a director as a configuration proposal applies itself here.
    // Best-effort for the same reason as above; the outcome is written into the task's thread.
    try {
      const { ConfigChangeService } = await import('./ConfigChangeService');
      await ConfigChangeService.onApprovalDecided(approval);
    } catch (error) {
      console.error('[agentiz] config proposal after approval failed', error);
    }

    return approval;
  }

  /**
   * The answer, written where an agent reads: the request's task thread.
   *
   * Straight into `AgentTaskComment`, never `AgentTaskService.addComment` — a human comment there
   * starts a pipeline run by itself — and marked `silent`, so no «в задаче написали комментарий»
   * trigger wakes on it: the graph that asked is continued by `completeApprovalWait`, and an agent
   * that asked through the API collects the answer on its own schedule. A task opened by
   * `POST /requests` exists only to carry the question, so the answer also closes it.
   */
  private static async writeAnswer(
    approval: AgentApprovalRequest,
    actor: AccessActor,
    option: { key: string; label: string } | null,
    attachments: AgentTaskAttachment[],
  ): Promise<void> {
    if (!approval.taskId) return;
    try {
      const lines = [
        approval.status === 'approved'
          ? option ? `**Ответ:** ${option.label}` : '**Ответ получен.**'
          : '**Отклонено.**',
      ];
      if (approval.decisionComment) lines.push('', approval.decisionComment);
      if (attachments.length) lines.push('', `Файлы: ${attachments.map((item) => item.fileName).join(', ')}`);
      await AgentTaskComment.create({
        taskId: approval.taskId,
        authorKind: 'human',
        authorName: actorName(actor) ?? await userName(approval.decidedByUserId),
        authorId: approval.decidedByUserId,
        runId: null,
        body: lines.join('\n'),
        origin: 'local',
        externalId: null,
        externalUrl: null,
        externalCreatedAt: null,
        meta: {
          kind: 'request.answer',
          silent: true,
          approvalId: approval.id,
          decision: approval.status,
          option: option?.key ?? null,
          attachmentIds: attachments.map((item) => item.id),
        },
      } as any);
      const task = await AgentTask.findByPk(approval.taskId);
      if (task && (task.tags ?? []).includes(HUMAN_REQUEST_TAG)) {
        await task.update({
          status: 'done',
          workflowStatus: approval.status === 'approved' ? 'Отвечено' : 'Отклонено',
          workflowStatusAt: new Date(),
        });
      }
    } catch (error) {
      console.error(`[agentiz] could not write the answer of request ${approval.id} into its task`, error);
    }
  }

  /**
   * Close every request the given workflow run still holds open.
   *
   * Called when a flow reaches a terminal status (`lib/workflow/runStore.ts`). Without it a
   * cancelled or failed flow leaves a blocking row in somebody's inbox forever, waiting for a
   * graph that is not there any more — the "заявка-сирота" risk of the plan. Deliberately not
   * routed through `decide`: nobody decided anything, and no `approval.decided` is emitted.
   */
  static async cancelForWorkflowRun(workflowRunId: string): Promise<number> {
    if (!workflowRunId) return 0;
    const [count] = await AgentApprovalRequest.update(
      { status: 'cancelled', decidedAt: new Date() },
      { where: { workflowRunId, status: 'pending' } },
    );
    return count;
  }

  /** Everything still waiting, in the projects the caller may see. Oldest first: it is a queue. */
  static async listPending(
    projectIds: string[],
    options: { taskId?: string | null; limit?: number } = {},
  ): Promise<AgentApprovalRequest[]> {
    if (projectIds.length === 0) return [];
    return AgentApprovalRequest.findAll({
      where: {
        projectId: { [Op.in]: projectIds },
        status: 'pending',
        ...(options.taskId ? { taskId: options.taskId } : {}),
      },
      order: [['createdAt', 'ASC']],
      limit: Math.min(Math.max(Math.floor(options.limit ?? 200), 1), 500),
    });
  }

  /** The read model both the panel card and the mobile/MCP payloads are built from. */
  static async describe(approval: AgentApprovalRequest): Promise<Record<string, unknown>> {
    const [task, run] = await Promise.all([
      approval.taskId ? AgentTask.findByPk(approval.taskId) : Promise.resolve(null),
      approval.runId ? AgentRun.findByPk(approval.runId) : Promise.resolve(null),
    ]);
    return {
      id: approval.id,
      projectId: approval.projectId,
      taskId: approval.taskId,
      taskTitle: task?.title ?? null,
      workflowRunId: approval.workflowRunId,
      nodeId: approval.nodeId,
      runId: approval.runId,
      runStatus: run?.status ?? null,
      runVerdict: run?.verdict ?? null,
      runVerdictReason: run?.verdictReason ?? null,
      // Facts about the work, so a surface showing this request does not have to send the reader
      // looking for them: the branch it went to and the commit it produced.
      runBranch: run?.branch ?? null,
      runCommitSha: run?.commitSha ?? null,
      runCommitUrl: run?.commitUrl ?? null,
      assigneeUserId: approval.assigneeUserId,
      assigneeToken: approval.assigneeToken,
      title: approval.title,
      message: approval.message,
      links: approval.links ?? [],
      status: approval.status,
      decidedByUserId: approval.decidedByUserId,
      decidedAt: approval.decidedAt,
      decisionComment: approval.decisionComment,
      category: approval.category,
      askedBy: approval.askedBy,
      question: approval.question,
      ...(approval.summary ? { summary: approval.summary } : {}),
      options: approval.options ?? [],
      answerKinds: approval.answerKinds ?? [],
      requestedByRunId: approval.requestedByRunId,
      answerOption: approval.answerOption,
      answerAttachmentIds: approval.answerAttachmentIds ?? [],
      createdAt: approval.createdAt,
      updatedAt: approval.updatedAt,
    };
  }
}

export function isApprovalStatus(value: unknown): value is AgentApprovalStatus {
  return typeof value === 'string'
    && ['pending', 'approved', 'rejected', 'cancelled', 'expired'].includes(value);
}

function actorUserId(actor: AccessActor): number | null {
  if (actor === null || actor === undefined) return null;
  const raw = typeof actor === 'object' ? actor.id : actor;
  const id = Number(raw);
  return Number.isFinite(id) ? id : null;
}
