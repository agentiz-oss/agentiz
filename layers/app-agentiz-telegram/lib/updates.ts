import { randomInt, randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { Op } from 'sequelize';
import { AgentProject } from '../../app-agentiz/models/AgentProject';
import { AgentTask } from '../../app-agentiz/models/AgentTask';
import { storeAttachmentFile } from '../../app-agentiz/lib/taskAttachments';
import { AgentTaskComment } from '../../app-agentiz/models/AgentTaskComment';
import { closeQuestionRequest } from './inbox';
import { isPublished, pickPublishedTask } from './continuation';
import { isClosedForWork, linksOf, type RememberedFile } from './existingTask';
import { AgentTelegramThread } from '../models/AgentTelegramThread';
import { AgentTelegramBot } from '../models/AgentTelegramBot';
import { AgentTelegramChat } from '../models/AgentTelegramChat';
import { AgentTelegramLinkCode } from '../models/AgentTelegramLinkCode';
import { appendMessage, authorOf, extractMessage, forceBatch, telegramFilesRoot } from './batches';
import { AgentTelegramBatch } from '../models/AgentTelegramBatch';
import { api, BOT_ROW_ID, botRow } from './bot';
import { TELEGRAM_FILE_MAX_BYTES } from './telegramApi';
import { emitAgentizEvent } from '../../app-agentiz/lib/workflow/events';
import { AGENTIZ_TELEGRAM_QUESTION, type AgentizTelegramQuestionPayload } from './events';

/**
 * What one delivery from Telegram does. Three things can happen and nothing else:
 *
 * 1. a **link command** (`/start CODE`, `/link CODE`, either with `@bot`) binds the chat it came
 *    from to the code's project and answers in the chat;
 * 2. a message in a **linked** chat joins that chat's open batch;
 * 3. everything else is ignored — a chat nobody linked is not ours to read.
 *
 * Every outcome is reported back as a short word for the route's log and for tests; the HTTP answer
 * to Telegram is 200 regardless, because a non-200 only makes Telegram re-deliver the same update.
 */

export type UpdateOutcome =
  | 'linked'
  | 'link_rejected'
  | 'appended'
  | 'answered'
  | 'forced'
  | 'ignored_mention'
  | 'question'
  | 'ignored_unlinked'
  | 'ignored_empty'
  | 'help'
  | 'membership'
  | 'ignored';

/** 8 chars from an alphabet with no look-alikes — readable aloud, typeable on a phone. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_TTL_MS = 30 * 60_000;

export function newLinkCodeValue(): string {
  let code = '';
  for (let i = 0; i < 8; i += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

export async function createLinkCode(projectId: string, createdBy: string | null): Promise<AgentTelegramLinkCode> {
  const project = await AgentProject.findByPk(projectId);
  if (!project) throw new Error(`Проект ${projectId} не найден`);
  return AgentTelegramLinkCode.create({
    code: newLinkCodeValue(),
    projectId,
    createdBy,
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
    usedAt: null,
    usedByChatId: null,
  });
}

/** `/start CODE`, `/start@bot CODE`, `/link CODE`, `/link@bot CODE`. */
export function parseLinkCommand(text: string): string | null {
  const match = /^\/(?:start|link)(?:@\w+)?\s+([A-Za-z0-9_-]{4,64})\s*$/.exec(text.trim());
  return match ? match[1].toUpperCase() : null;
}

function chatTitle(chat: Record<string, any>): string | null {
  return chat.title ?? ([chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || null);
}

async function reply(chatId: number | string, text: string, replyTo?: number): Promise<void> {
  try {
    const client = await api();
    await client?.sendMessage(chatId, text, replyTo);
  } catch (error) {
    // A reply is a courtesy; failing to send it must not fail the link or the append.
    console.warn(`[app-agentiz-telegram] reply to ${chatId} failed: ${(error as Error).message}`);
  }
}

async function link(code: string, message: Record<string, any>): Promise<UpdateOutcome> {
  const chat = message.chat ?? {};
  const chatId = String(chat.id);
  const row = await AgentTelegramLinkCode.findOne({
    where: { code, usedAt: null, expiresAt: { [Op.gt]: new Date() } },
  });
  if (!row) {
    await reply(chatId, 'Код не подошёл: он неверный, уже использован или истёк. Получите новый в настройках проекта Agentiz.', message.message_id);
    return 'link_rejected';
  }
  const project = await AgentProject.findByPk(row.projectId);
  if (!project) {
    await reply(chatId, 'Проект, для которого выдан код, больше не существует.', message.message_id);
    return 'link_rejected';
  }

  const linkedBy = message.from
    ? [message.from.first_name, message.from.last_name].filter(Boolean).join(' ') || message.from.username || null
    : message.author_signature ?? null;
  const existing = await AgentTelegramChat.findOne({ where: { chatId } });
  // A chat belongs to one project; re-linking moves it — that is what sending a new code means.
  if (existing) {
    await existing.update({
      projectId: row.projectId,
      title: chatTitle(chat),
      chatType: chat.type ?? null,
      linkedBy,
      isActive: true,
    });
  } else {
    await AgentTelegramChat.create({
      chatId,
      projectId: row.projectId,
      title: chatTitle(chat),
      chatType: chat.type ?? null,
      linkedBy,
      isActive: true,
      lastMessageAt: null,
    });
  }
  await row.update({ usedAt: new Date(), usedByChatId: chatId });

  const privacyHint = chat.type === 'group' || chat.type === 'supergroup'
    ? '\n\nЧтобы я видел все сообщения, а не только команды: у @BotFather — /setprivacy → Disable (или сделайте меня администратором чата).'
    : '';
  await reply(
    chatId,
    `Код подтверждён ✅ Чат «${chatTitle(chat) ?? chatId}» привязан к проекту «${project.name}». Дальше сообщения отсюда собираются в пачки и уходят в Agentiz.${privacyHint}`,
    message.message_id,
  );
  return 'linked';
}

async function noteDelivery(): Promise<void> {
  await AgentTelegramBot.increment('updateCount', { where: { id: BOT_ROW_ID } }).catch(() => {});
  await AgentTelegramBot.update({ lastUpdateAt: new Date() }, { where: { id: BOT_ROW_ID } }).catch(() => {});
}

/**
 * A message that only tags people («@olya», «@olya @petr ?») — somebody calling a colleague into the
 * thread, usually as a reply to the bot's question. It says nothing about the task: as an answer it
 * would start a round of triage on «(без текста)», and as a message it would become a task titled
 * by a username. Mentions are read from the entities (a `text_mention` has no `@` in the text);
 * whatever is left must be punctuation and spaces only.
 */
export function onlyMentions(message: Record<string, any>): boolean {
  if (message.photo || message.video || message.video_note || message.animation || message.document
    || message.audio || message.voice || message.sticker) return false;
  const text = String(message.text ?? message.caption ?? '');
  const entities: Array<{ type?: string; offset?: number; length?: number }> = message.entities ?? message.caption_entities ?? [];
  const mentions = entities.filter((entity) => entity.type === 'mention' || entity.type === 'text_mention');
  if (!text.trim() || mentions.length === 0) return false;
  let rest = text;
  // Right to left, so earlier offsets stay valid. Offsets are UTF-16 units — a JS string's own.
  for (const entity of [...mentions].sort((a, b) => Number(b.offset) - Number(a.offset))) {
    rest = rest.slice(0, Number(entity.offset)) + rest.slice(Number(entity.offset) + Number(entity.length));
  }
  return !/[\p{L}\p{N}]/u.test(rest);
}

/**
 * The message with the bot's own mention cut out, or `null` when it does not mention the bot.
 * Matched by entity, not by substring: `@agentiz_ai_bot_fan` is somebody else, and a `text_mention`
 * of the bot carries its id rather than a name.
 */
export function questionToBot(message: Record<string, any>, bot: { username: string | null; botUserId: string | null }): string | null {
  const text = String(message.text ?? message.caption ?? '');
  const entities: Array<{ type?: string; offset?: number; length?: number; user?: { id?: number } }> = message.entities ?? message.caption_entities ?? [];
  const own = entities.filter((entity) => {
    if (entity.type === 'mention' && bot.username) {
      return text.slice(Number(entity.offset), Number(entity.offset) + Number(entity.length)).toLowerCase() === `@${bot.username.toLowerCase()}`;
    }
    return entity.type === 'text_mention' && bot.botUserId !== null && String(entity.user?.id) === String(bot.botUserId);
  });
  if (own.length === 0) return null;
  let rest = text;
  for (const entity of [...own].sort((a, b) => Number(b.offset) - Number(a.offset))) {
    rest = rest.slice(0, Number(entity.offset)) + rest.slice(Number(entity.offset) + Number(entity.length));
  }
  return rest.replace(/^[\s,:—-]+/, '').trim();
}

function raiseQuestion(chat: AgentTelegramChat, message: Record<string, any>, text: string, previous?: AgentTelegramThread): UpdateOutcome {
  const extracted = extractMessage(message);
  const firstLine = text.split('\n').map((line) => line.trim()).find(Boolean) ?? '';
  const payload: AgentizTelegramQuestionPayload = {
    projectId: chat.projectId,
    chatId: chat.chatId,
    chatTitle: chat.title ?? null,
    messageId: Number(message.message_id),
    text,
    title: firstLine.length > 120 ? `${firstLine.slice(0, 119)}…` : firstLine,
    from: authorOf(message),
    ...(extracted?.fromUserId ? { fromUserId: extracted.fromUserId } : {}),
    ...(extracted?.fromUsername ? { fromUsername: extracted.fromUsername } : {}),
    date: new Date(Number(message.date ?? Date.now() / 1000) * 1000).toISOString(),
    ...(previous ? { previousAnswer: previous.text ?? '', previousTaskId: previous.taskId } : {}),
  };
  emitAgentizEvent(AGENTIZ_TELEGRAM_QUESTION, payload);
  return 'question';
}

export async function handleUpdate(update: Record<string, any>): Promise<UpdateOutcome> {
  await noteDelivery();

  if (update.my_chat_member) {
    // Added to or removed from a chat. Removal deactivates the link: messages can no longer arrive,
    // and a linked chat that silently receives nothing is exactly the state nobody notices.
    const event = update.my_chat_member;
    const status = String(event.new_chat_member?.status ?? '');
    if (status === 'left' || status === 'kicked') {
      await AgentTelegramChat.update({ isActive: false }, { where: { chatId: String(event.chat?.id) } });
    }
    return 'membership';
  }

  const message = update.message ?? update.channel_post;
  if (!message || !message.chat) return 'ignored';
  const text = String(message.text ?? '').trim();

  const code = parseLinkCommand(text);
  if (code) return link(code, message);

  const chatId = String(message.chat.id);
  const chat = await AgentTelegramChat.findOne({ where: { chatId, isActive: true } });
  if (!chat) {
    if (message.chat.type === 'private' && text.startsWith('/')) {
      await reply(
        chatId,
        'Я собираю сообщения из рабочих чатов в задачи Agentiz. Добавьте меня в чат и отправьте туда код привязки из настроек проекта: /link КОД.',
      );
      return 'help';
    }
    return 'ignored_unlinked';
  }

  // Only tags, no words: not an answer and not a task — the bot stays out of it.
  if (onlyMentions(message)) return 'ignored_mention';

  // A reply to something the bot said about a task belongs to that task, not to a new batch.
  const repliedTo = Number(message.reply_to_message?.message_id ?? NaN);
  if (Number.isFinite(repliedTo)) {
    const thread = await AgentTelegramThread.findOne({ where: { chatId, messageId: repliedTo } });
    // A reply to the bot's own answer is the next question of that conversation, not task input.
    if (thread?.kind === 'answer') {
      return raiseQuestion(chat, message, questionToBot(message, await botRow()) ?? text, thread);
    }
    if (thread && isForce(text)) {
      const batch = await joinedBatch(thread);
      if (batch) return force(batch, message);
    }
    if (thread) return replyToThread(chat, thread, message, text);
  }

  const asked = questionToBot(message, await botRow());
  if (asked !== null) {
    // Only the mention and nothing else is a greeting, not a question — and not a task either.
    if (!asked) return 'ignored_mention';
    return raiseQuestion(chat, message, asked);
  }

  // Commands addressed to bots are not content.
  if (text.startsWith('/')) return 'ignored';
  const extracted = extractMessage(message);
  if (!extracted) return 'ignored_empty';
  await appendMessage(chat, extracted);
  return 'appended';
}

/**
 * A reply to something the bot said about a task. Where it goes depends on what became of the task:
 * not published yet — it is a correction of that very task and goes into its thread (a finished one
 * included, the next round picks the work up); already published — a new task that carries the old
 * one's context, because the change is in main and reopening it would rewrite history.
 * A «published» message lists several tasks: the one named in the reply, else the last.
 */
async function replyToThread(chat: AgentTelegramChat, thread: AgentTelegramThread, message: Record<string, any>, text: string): Promise<UpdateOutcome> {
  const listed = thread.kind === 'published';
  let task: AgentTask | null;
  if (listed) {
    task = await pickPublishedTask((thread.text ?? '').split(',').map((id) => id.trim()).filter(Boolean), text);
    if (!task) return 'ignored';
  } else {
    task = await AgentTask.findByPk(thread.taskId);
    // Everything but a published task keeps the old path, a missing task included.
    if (!task || thread.kind === 'question' || !isPublished(task)) return answer(thread, message);
  }

  const extracted = extractMessage(message);
  if (!extracted) return 'ignored_empty';
  await appendMessage(chat, { ...extracted, continuesTaskId: task.id });
  await reply(
    thread.chatId,
    `Задача «${task.title}» уже опубликована — завожу новую, с её контекстом. Если есть что добавить, пишите: соберу сообщения за несколько минут.`,
    message.message_id,
  );
  return 'appended';
}

/**
 * A Telegram reply to the bot's note about a task: a comment in that task's thread, files attached
 * to the task. The comment is `human` and carries no `runId`, so it raises `agentiz.task.commented`
 * — the next round of the graph starts from it.
 */
async function answer(thread: AgentTelegramThread, message: Record<string, any>): Promise<UpdateOutcome> {
  const task = await AgentTask.findByPk(thread.taskId);
  if (!task) return 'ignored';
  const extracted = extractMessage(message);
  const author = authorOf(message);
  const files: string[] = [];
  const remembered: RememberedFile[] = [];
  if (extracted?.media) {
    try {
      const client = await api();
      if (client) {
        // Staged beside the batch files (same volume), then moved into the task — never in memory.
        const staged = path.join(telegramFilesRoot(), 'replies', `${randomUUID()}.tmp`);
        try {
          await client.downloadTo(extracted.media.fileId, staged, TELEGRAM_FILE_MAX_BYTES);
          const stored = await storeAttachmentFile({
            taskId: task.id,
            fileName: extracted.media.fileName ?? `${extracted.media.kind}-${extracted.messageId}`,
            mimeType: extracted.media.mimeType,
            filePath: staged,
            maxBytes: TELEGRAM_FILE_MAX_BYTES,
            uploadedById: null,
            uploadedByName: author,
          });
          files.push(stored.fileName);
          remembered.push({ fileUniqueId: extracted.media.fileUniqueId, sha256: stored.sha256 });
        } finally {
          await fs.promises.rm(staged, { force: true }).catch(() => {});
        }
      }
    } catch (error) {
      files.push(`(файл не скачан: ${(error as Error).message})`);
    }
  }
  const text = extracted?.text ?? '';
  // A task that was already worked on gets the person's word as a correction, with what to do next.
  const corrected = (thread.kind === 'note' || thread.kind === 'created') && task.status === 'done';
  const body = [
    thread.kind === 'question'
      ? `Ответ на уточнение из Telegram (${author}):`
      : corrected ? `Корректировка из Telegram (${author}) к уже сделанной задаче:` : `Дополнение из Telegram (${author}):`,
    text || '(без текста)',
    files.length ? `Файлы: ${files.join(', ')}` : '',
    corrected
      ? 'Задача уже была разобрана и сделана, но ещё не опубликована. Проверь, как корректировка ложится на сделанное (результаты прошлых запусков и код в рабочей папке): если неясно — задай уточнение, если ясно — сразу добавь исправления.'
      : '',
  ].filter(Boolean).join('\n\n');
  // Straight into the model, not AgentTaskService.addComment: that one also starts a pipeline run
  // for a human comment (spec.triggers.humanComment), and what an answer leads to is the graph's
  // decision. The model's own @AfterCreate still raises `agentiz.task.commented`.
  await AgentTaskComment.create({
    taskId: task.id,
    authorKind: 'human',
    authorName: author,
    authorId: null,
    runId: null,
    body,
    origin: 'local',
    externalId: null,
    externalUrl: null,
    externalCreatedAt: null,
    meta: {
      kind: 'telegram.reply', chatId: thread.chatId, messageId: message.message_id, threadKind: thread.kind,
      files: remembered, links: linksOf([text, ...(extracted?.links ?? [])].join('\n')),
      ...(isClosedForWork(task) ? { silent: true } : {}),
    },
  } as any);
  if (thread.kind === 'question' && !thread.answeredAt) {
    await thread.update({ answeredAt: new Date() });
    // The same question may be waiting in the inbox: it has been answered.
    await closeQuestionRequest(task.id);
  }
  const closed = isClosedForWork(task) ? ' Задача закрыта, в работу не берётся.' : '';
  await reply(thread.chatId, `Принял, добавил в задачу «${task.title}».${closed}`, message.message_id);
  return 'answered';
}

/** «force», «форс», «принудительно» — alone, maybe after the bot's mention. */
export function isForce(text: string): boolean {
  return /^(?:@\w+\s+)?(?:force|форс|принудительно)[\s.!]*$/iu.test(text.trim());
}

/**
 * The batch the bot's «такой файл уже есть» was about. A `duplicate` note names it; a `note` sent
 * before that kind existed did not, so there it is the newest batch of that chat joined to the task
 * (joined = no number of its own) before the note was sent.
 */
async function joinedBatch(thread: AgentTelegramThread): Promise<AgentTelegramBatch | null> {
  if (thread.kind === 'duplicate') return thread.text ? AgentTelegramBatch.findByPk(thread.text) : null;
  if (thread.kind !== 'note') return null;
  return AgentTelegramBatch.findOne({
    where: { chatId: thread.chatId, taskId: thread.taskId, number: null, status: 'closed', closedAt: { [Op.lte]: thread.createdAt } },
    order: [['closedAt', 'DESC']],
  });
}

/** Detaches the batch from the task it joined and raises it again as a new task — the graph does the rest. */
async function force(batch: AgentTelegramBatch, message: Record<string, any>): Promise<UpdateOutcome> {
  try {
    await forceBatch(batch);
  } catch (error) {
    await reply(batch.chatId, `Не получилось запустить принудительно: ${(error as Error).message}`, message.message_id);
    return 'ignored';
  }
  await reply(batch.chatId, 'Принято: завожу отдельную задачу и разбираю заново.', message.message_id);
  return 'forced';
}
