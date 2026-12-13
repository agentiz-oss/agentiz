import { AgentApprovalRequest } from '../../app-agentiz/models/AgentApprovalRequest';
import { AgentTask } from '../../app-agentiz/models/AgentTask';
import { AgentTaskComment } from '../../app-agentiz/models/AgentTaskComment';
import { ApprovalService } from '../../app-agentiz/services/ApprovalService';
import type { ApprovalAnswer } from '../../app-agentiz/lib/approvalListeners';
import { AgentTelegramThread } from '../models/AgentTelegramThread';
import { api } from './bot';
import { isClosedForWork } from './existingTask';

/**
 * The Telegram flows' way into the inbox. A question the bot asks in the chat, or a thing that is
 * stuck, is also an `AgentApprovalRequest` — the same row the director of smm-agent leaves through
 * `POST /requests` — so a person sees it in the panel and on the phone, not only in a chat they may
 * not be reading. The request holds **no flow**: a parked flow would make the task look busy and
 * the comment round that an answer starts would be skipped (`skipIfFlowActive`).
 *
 * Either side answers, the other follows: a person answering in the inbox → `answerFromInbox` writes
 * the answer into the task as an ordinary human comment and says so in the chat; a reply in Telegram
 * → `closeQuestionRequest` closes the row.
 */

export const QUESTION_CATEGORY = 'Уточнения из Telegram';
/** `nodeId` of the requests a Telegram question opens — what the answer listener recognises them by. */
export const QUESTION_KEY = 'telegram.ask';

interface OpenInput {
  projectId: string;
  taskId: string | null;
  /** One open request per (project, key[, task]): a repeat refreshes the text instead of piling up. */
  key: string;
  category: string;
  title: string;
  text: string;
  askedBy: string;
}

export async function openInboxRequest(input: OpenInput): Promise<AgentApprovalRequest> {
  const where = { projectId: input.projectId, nodeId: input.key, status: 'pending', ...(input.taskId ? { taskId: input.taskId } : {}) };
  const existing = await AgentApprovalRequest.findOne({ where });
  if (existing) {
    await existing.update({ title: input.title.slice(0, 250), message: input.text, question: input.text });
    return existing;
  }
  const { approval } = await ApprovalService.request({
    projectId: input.projectId,
    taskId: input.taskId,
    nodeId: input.key,
    title: input.title,
    message: input.text,
    category: input.category,
    askedBy: input.askedBy,
    question: input.text,
    answerKinds: ['text', 'files', 'voice'],
  } as any);
  return approval;
}

/** The thing that was stuck is not any more: the open requests of that key go away without a decision. */
export async function closeInboxRequests(projectId: string, key: string, note: string, taskId?: string): Promise<number> {
  const rows = await AgentApprovalRequest.findAll({
    where: { projectId, nodeId: key, status: 'pending', ...(taskId ? { taskId } : {}) },
  });
  for (const row of rows) await row.update({ status: 'cancelled', decidedAt: new Date(), decisionComment: note });
  return rows.length;
}

/** A reply in Telegram answered the question: the row in the inbox has nothing left to ask. */
export async function closeQuestionRequest(taskId: string): Promise<void> {
  const rows = await AgentApprovalRequest.findAll({ where: { nodeId: QUESTION_KEY, taskId, status: 'pending' } });
  for (const row of rows) await row.update({ status: 'approved', decidedAt: new Date(), decisionComment: 'Ответили в Telegram' });
}

/**
 * Someone answered in the inbox. The answer goes where a Telegram reply would have gone — a human
 * comment in the task (not silent, so the next round starts) — and into the chat, as an answer to
 * the question, so the people there do not answer it again.
 */
export async function answerFromInbox(approval: AgentApprovalRequest, answer: ApprovalAnswer): Promise<boolean> {
  if (approval.nodeId !== QUESTION_KEY || !approval.taskId) return false;
  const task = await AgentTask.findByPk(approval.taskId);
  if (!task) return false;
  const who = answer.answeredBy ?? 'панель';
  const text = [answer.option ? answer.option.label : '', answer.comment].filter(Boolean).join('\n\n') || '(без текста)';
  await AgentTaskComment.create({
    taskId: task.id,
    authorKind: 'human',
    authorName: who,
    authorId: approval.decidedByUserId,
    runId: null,
    body: [`Ответ на уточнение из панели (${who}):`, text, answer.files.length ? `Файлы: ${answer.files.join(', ')}` : ''].filter(Boolean).join('\n\n'),
    origin: 'local',
    externalId: null,
    externalUrl: null,
    externalCreatedAt: null,
    meta: { kind: 'inbox.answer', approvalId: approval.id, ...(isClosedForWork(task) ? { silent: true } : {}) },
  } as any);

  const thread = await AgentTelegramThread.findOne({
    where: { taskId: task.id, kind: 'question', answeredAt: null },
    order: [['createdAt', 'DESC']],
  });
  if (thread) {
    await thread.update({ answeredAt: new Date() });
    try {
      const client = await api();
      await client?.sendMessage(thread.chatId, `✅ Вопрос решён в панели (${who}):\n\n${text.slice(0, 1500)}\n\nЗадачу «${task.title}» разбираю заново.`, thread.messageId);
    } catch (error) {
      console.warn(`[app-agentiz-telegram] ответ из панели в чат не отправлен: ${(error as Error).message}`);
    }
  }
  return true;
}

