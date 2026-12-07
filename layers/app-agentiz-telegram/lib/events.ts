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
  /**
   * Somebody answered «force» to the bot's «такой файл уже есть»: make a task of this batch even
   * though it looks like an existing one. Absent on every ordinary batch.
   */
  force?: true;
}

export class EventAgentizTelegramBatch {
  key = AGENTIZ_TELEGRAM_BATCH;
  name = 'Agentiz: сообщения из Telegram';
  description = 'В привязанный к проекту Telegram-чат пришли сообщения; собраны за 5 минут в одну пачку';
  arguments = [Object];
}

/**
 * A message in a linked chat addressed to the bot itself (it mentions @<bot>), or a reply to one of
 * the bot's answers. Not a request for work: it never enters a batch, and what answers it is the
 * graph's decision (usually a pipeline whose agent reads the project through the Agent API).
 */
export const AGENTIZ_TELEGRAM_QUESTION = 'agentiz.telegram.question';

export interface AgentizTelegramQuestionPayload {
  projectId: string;
  chatId: string;
  chatTitle: string | null;
  messageId: number;
  /** The question with the bot's mention cut out. */
  text: string;
  /** First line, ≤ 120 chars — a ready task title. */
  title: string;
  from: string;
  fromUserId?: number;
  fromUsername?: string;
  date: string;
  /** For a reply to the bot's answer: the bot's message being replied to, as text. */
  previousAnswer?: string;
  /** …and the task that answer was produced for. */
  previousTaskId?: string;
}

export class EventAgentizTelegramQuestion {
  key = AGENTIZ_TELEGRAM_QUESTION;
  name = 'Agentiz: вопрос боту в Telegram';
  description = 'В привязанном чате упомянули бота (или ответили на его ответ) — это вопрос к нему, а не правка';
  arguments = [Object];
}

export const telegramWorkflowEvents = [EventAgentizTelegramBatch, EventAgentizTelegramQuestion];
