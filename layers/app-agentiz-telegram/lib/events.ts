/**
 * The one fact this layer raises: a chat's batch closed.
 *
 * Raised on the app-manager emitter through the core's `emitAgentizEvent`, the same seam task and
 * repository facts use; declaring the class in this layer's `events` collection is what puts it in
 * the canvas dropdown. The bot itself creates **no task** — what a batch becomes is the graph's
 * decision (`agentiz.telegram.task` is the usual one), exactly as a repository push creates nothing
 * until `agentiz.task.create` says so.
 */
export const AGENTIZ_TELEGRAM_BATCH = 'agentiz.telegram.batch';

export interface AgentizTelegramBatchPayload {
  projectId: string;
  batchId: string;
  chatId: string;
  chatTitle: string | null;
  /** First meaningful line, ≤ 120 chars — a ready task title. */
  title: string;
  /** Every message, author and time first — what a task description is made of. */
  text: string;
  messageCount: number;
  fileCount: number;
  authors: string[];
  openedAt: string;
  closedAt: string;
}

export class EventAgentizTelegramBatch {
  key = AGENTIZ_TELEGRAM_BATCH;
  name = 'Agentiz: сообщения из Telegram';
  description = 'В привязанный к проекту Telegram-чат пришли сообщения; собраны за 5 минут в одну пачку';
  arguments = [Object];
}

export const telegramWorkflowEvents = [EventAgentizTelegramBatch];
