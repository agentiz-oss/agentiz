import fs from 'fs';
import { createHash } from 'crypto';
import path from 'path';
import { Op } from 'sequelize';
import { emitAgentizEvent } from '../../app-agentiz/lib/workflow/events';
import { sanitizeFileName } from '../../app-agentiz/lib/taskAttachments';
import { AgentTelegramBatch } from '../models/AgentTelegramBatch';
import type { TelegramBatchFile, TelegramBatchMessage, TelegramMediaRef } from '../models/AgentTelegramBatch';
import { AgentTelegramChat } from '../models/AgentTelegramChat';
import { api } from './bot';
import { TELEGRAM_FILE_MAX_BYTES } from './telegramApi';
import { AGENTIZ_TELEGRAM_BATCH, type AgentizTelegramBatchPayload } from './events';

/**
 * The collection window: the first message of a quiet chat opens a batch, everything arriving in
 * the window joins it, and then it closes — fixed from the first message, not sliding, so a chat
 * that never goes quiet still produces a batch every N minutes instead of none.
 *
 * **The length is the graph's**, set on the trigger node (`windowMinutes`). A chat has one window
 * however many flows listen to it — a batch is one object, not one per listener — so when several
 * bound triggers cover a chat the **shortest** wins: a flow that wants five minutes must not be
 * made to wait an hour by another. No trigger bound (the engine is still starting, or no graph
 * listens) means {@link DEFAULT_WINDOW_MINUTES}; `AGENTIZ_TELEGRAM_WINDOW_SEC` overrides that
 * default for tests.
 */
export const DEFAULT_WINDOW_MINUTES = 5;

interface WindowClaim { projectId: string; chatIds: string[]; windowMs: number }

const WINDOWS_KEY = Symbol.for('agentiz.telegram.windowClaims');

function windowClaims(): Map<string, WindowClaim> {
  const holder = globalThis as unknown as Record<symbol, Map<string, WindowClaim>>;
  holder[WINDOWS_KEY] ??= new Map();
  return holder[WINDOWS_KEY];
}

/** Called by a trigger node's `bind`, keyed by its `listenerKey`. */
export function claimWindow(listenerKey: string, claim: WindowClaim): void {
  windowClaims().set(listenerKey, claim);
}

export function releaseWindow(listenerKey: string): void {
  windowClaims().delete(listenerKey);
}

function defaultWindowMs(): number {
  const configured = Number(process.env.AGENTIZ_TELEGRAM_WINDOW_SEC);
  return Number.isFinite(configured) && configured > 0 ? configured * 1000 : DEFAULT_WINDOW_MINUTES * 60_000;
}

export function windowMs(chat?: Pick<AgentTelegramChat, 'chatId' | 'projectId'>): number {
  if (!chat) return defaultWindowMs();
  let shortest: number | null = null;
  for (const claim of windowClaims().values()) {
    if (claim.projectId && claim.projectId !== chat.projectId) continue;
    if (claim.chatIds.length > 0 && !claim.chatIds.includes(chat.chatId)) continue;
    shortest = shortest === null ? claim.windowMs : Math.min(shortest, claim.windowMs);
  }
  return shortest ?? defaultWindowMs();
}

/** Where downloaded files wait for a task to adopt them. Beside the task attachments, same volume. */
export function telegramFilesRoot(): string {
  return process.env.AGENTIZ_TELEGRAM_FILES_DIR
    ? path.resolve(process.env.AGENTIZ_TELEGRAM_FILES_DIR)
    : path.resolve(process.cwd(), 'data', 'telegram-files');
}

export function batchFileDiskPath(storagePath: string): string {
  const root = telegramFilesRoot();
  const resolved = path.resolve(root, storagePath);
  if (!resolved.startsWith(root + path.sep)) throw new Error('telegram file path escapes its root');
  return resolved;
}

// ---------------------------------------------------------------------------
// reading a Telegram message
// ---------------------------------------------------------------------------

type RawMessage = Record<string, any>;

function personName(user: Record<string, any> | undefined): string {
  if (!user) return '';
  const full = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
  return full || (user.username ? `@${user.username}` : '') || (user.title ?? '');
}

/** Who wrote it, as a person reading the chat would name them. */
export function authorOf(message: RawMessage): string {
  return personName(message.from)
    || message.author_signature
    || personName(message.sender_chat)
    || 'неизвестно';
}

function mediaOf(message: RawMessage): TelegramMediaRef | null {
  const pick = (kind: TelegramMediaRef['kind'], file: Record<string, any> | undefined, fallbackName: string) => {
    if (!file?.file_id) return null;
    return {
      kind,
      fileId: String(file.file_id),
      fileUniqueId: String(file.file_unique_id ?? file.file_id),
      fileName: file.file_name ? String(file.file_name) : fallbackName,
      mimeType: file.mime_type ? String(file.mime_type) : null,
      size: typeof file.file_size === 'number' ? file.file_size : null,
    };
  };
  const id = message.message_id;
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    // Sizes come smallest first; the last one is the original.
    const largest = message.photo[message.photo.length - 1];
    return { ...pick('photo', largest, `photo-${id}.jpg`)!, mimeType: 'image/jpeg' };
  }
  return pick('video', message.video, `video-${id}.mp4`)
    ?? pick('video_note', message.video_note, `video-note-${id}.mp4`)
    ?? pick('animation', message.animation, `animation-${id}.mp4`)
    ?? pick('document', message.document, `document-${id}`)
    ?? pick('audio', message.audio, `audio-${id}.mp3`)
    ?? pick('voice', message.voice, `voice-${id}.ogg`)
    ?? null;
}

/**
 * The part of a message a batch keeps, or `null` for one that carries nothing worth a task
 * (a service message: someone joined, the title changed, a pin).
 */
export function extractMessage(message: RawMessage): TelegramBatchMessage | null {
  const text = String(message.text ?? message.caption ?? '').trim();
  const media = mediaOf(message);
  if (!text && !media) return null;
  const links = [...(message.entities ?? []), ...(message.caption_entities ?? [])]
    .filter((entity: Record<string, any>) => entity.type === 'text_link' && entity.url)
    .map((entity: Record<string, any>) => String(entity.url));
  const forwarded = message.forward_origin
    ? personName(message.forward_origin.sender_user) || message.forward_origin.sender_user_name
      || personName(message.forward_origin.chat) || message.forward_origin.author_signature || ''
    : '';
  return {
    messageId: Number(message.message_id),
    date: new Date(Number(message.date ?? Date.now() / 1000) * 1000).toISOString(),
    from: forwarded ? `${authorOf(message)} (переслано от ${forwarded})` : authorOf(message),
    // The person who sent it into this chat, not the forwarded original's author: they are the one
    // a question about the message can reach.
    ...(typeof message.from?.id === 'number' && !message.from.is_bot ? { fromUserId: message.from.id } : {}),
    ...(message.from?.username && !message.from.is_bot ? { fromUsername: String(message.from.username) } : {}),
    text,
    ...(links.length ? { links } : {}),
    media,
  };
}

// ---------------------------------------------------------------------------
// filling a batch
// ---------------------------------------------------------------------------

/**
 * Appends are serialized per chat in this process. Two messages arriving together (an album is
 * delivered as several updates at once) would otherwise both see "no open batch" and open two.
 * One server process serves the webhook, so an in-process queue is the whole lock needed; it sits
 * on a `Symbol.for` global for the usual tsx double-instantiation reason.
 */
const QUEUE_KEY = Symbol.for('agentiz.telegram.chatQueues');

function chatQueues(): Map<string, Promise<unknown>> {
  const holder = globalThis as unknown as Record<symbol, Map<string, Promise<unknown>>>;
  holder[QUEUE_KEY] ??= new Map();
  return holder[QUEUE_KEY];
}

export function serializedPerChat<T>(chatId: string, work: () => Promise<T>): Promise<T> {
  const queues = chatQueues();
  const previous = queues.get(chatId) ?? Promise.resolve();
  const next: Promise<T> = previous.catch((): undefined => undefined).then(work);
  const tail: Promise<unknown> = next.catch((): undefined => undefined);
  queues.set(chatId, tail);
  void tail.then(() => {
    if (queues.get(chatId) === tail) queues.delete(chatId);
  });
  return next;
}

export async function appendMessage(
  chat: AgentTelegramChat,
  message: TelegramBatchMessage,
  now: Date = new Date(),
): Promise<AgentTelegramBatch> {
  return serializedPerChat(chat.chatId, async () => {
    const candidate = await AgentTelegramBatch.findOne({
      where: { chatId: chat.chatId, status: 'open', closesAt: { [Op.gt]: now } },
      order: [['openedAt', 'DESC']],
    });
    // A continuation of a published task is its own batch: another person's words in the same window
    // must not become part of it, and two continuations of different tasks must not merge.
    const keyOf = (messages: TelegramBatchMessage[]) => messages.find((item) => item.continuesTaskId)?.continuesTaskId ?? '';
    const open = candidate && (keyOf(candidate.messages) === (message.continuesTaskId ?? '') || candidate.messages.some((item) => item.messageId === message.messageId))
      ? candidate
      : null;
    await chat.update({ lastMessageAt: now });
    if (open) {
      // Telegram re-delivers an update it did not get a 200 for; the same message twice is one.
      if (open.messages.some((item) => item.messageId === message.messageId)) return open;
      await open.update({ messages: [...open.messages, message] });
      return open;
    }
    return AgentTelegramBatch.create({
      chatId: chat.chatId,
      projectId: chat.projectId,
      status: 'open',
      openedAt: now,
      closesAt: new Date(now.getTime() + windowMs(chat)),
      closedAt: null,
      messages: [message],
      files: null,
      taskId: null,
      error: null,
    });
  });
}

// ---------------------------------------------------------------------------
// closing a batch
// ---------------------------------------------------------------------------

function clock(iso: string): string {
  return `${iso.slice(11, 16)} UTC`;
}

const MEDIA_WORDS: Record<TelegramMediaRef['kind'], string> = {
  photo: 'фото',
  video: 'видео',
  video_note: 'видеосообщение',
  animation: 'анимация',
  document: 'файл',
  audio: 'аудио',
  voice: 'голосовое',
  sticker: 'стикер',
};

/** The batch as one text: author and time per message, attachments named inline. */
export function batchText(messages: TelegramBatchMessage[], files: TelegramBatchFile[] | null): string {
  const fileByMessage = new Map((files ?? []).map((file) => [file.messageId, file]));
  return messages
    .map((message) => {
      const lines = [`**${message.from}** · ${clock(message.date)}`];
      if (message.text) lines.push(message.text);
      if (message.media) {
        const file = fileByMessage.get(message.messageId);
        const word = MEDIA_WORDS[message.media.kind] ?? 'файл';
        const name = file?.fileName ?? message.media.fileName ?? '';
        lines.push(file?.error
          ? `[${word} ${name}: не скачано — ${file.error}]`
          : `[${word}: ${name}]`);
      }
      return lines.join('\n');
    })
    .join('\n\n');
}

/** A task title out of the batch: the first line anybody typed, or a description of what came. */
export function batchTitle(messages: TelegramBatchMessage[]): string {
  for (const message of messages) {
    const line = message.text.split('\n').map((item) => item.trim()).find(Boolean);
    if (line) return line.length > 120 ? `${line.slice(0, 117)}…` : line;
  }
  const media = messages.filter((message) => message.media).length;
  return media > 0 ? `Из Telegram: ${media} вложени${media === 1 ? 'е' : 'й'} без текста` : 'Из Telegram';
}

export function batchPayload(batch: AgentTelegramBatch, chatTitle: string | null): AgentizTelegramBatchPayload {
  const messages = batch.messages ?? [];
  return {
    projectId: batch.projectId,
    batchId: batch.id,
    chatId: batch.chatId,
    chatTitle,
    title: batchTitle(messages),
    text: batchText(messages, batch.files),
    messageCount: messages.length,
    fileCount: (batch.files ?? []).filter((file) => file.storagePath).length,
    authors: [...new Set(messages.map((message) => message.from))],
    openedAt: new Date(batch.openedAt).toISOString(),
    closedAt: new Date(batch.closedAt ?? new Date()).toISOString(),
  };
}

/**
 * Downloads every file of the batch to its own directory. A file that cannot be had (over 20 MB on
 * the cloud Bot API, over `TELEGRAM_FILE_MAX_BYTES` on a local one) is recorded with its reason and named in the text — the batch still closes.
 */
async function downloadFiles(batch: AgentTelegramBatch): Promise<TelegramBatchFile[]> {
  const client = await api();
  const files: TelegramBatchFile[] = [];
  for (const message of batch.messages ?? []) {
    const media = message.media;
    if (!media) continue;
    const fileName = sanitizeFileName(media.fileName ?? `${media.kind}-${message.messageId}`);
    const base: TelegramBatchFile = { messageId: message.messageId, kind: media.kind, fileName, mimeType: media.mimeType, size: media.size };
    if (!client) {
      files.push({ ...base, error: 'токен бота не задан' });
      continue;
    }
    try {
      const storagePath = path.join(batch.id, `${message.messageId}-${fileName}`);
      const diskPath = batchFileDiskPath(storagePath);
      const size = await client.downloadTo(media.fileId, `${diskPath}.tmp`, TELEGRAM_FILE_MAX_BYTES);
      await fs.promises.rename(`${diskPath}.tmp`, diskPath);
      const hash = createHash('sha256');
      for await (const chunk of fs.createReadStream(diskPath)) hash.update(chunk as Buffer);
      files.push({ ...base, size, storagePath, sha256: hash.digest('hex') });
    } catch (error) {
      files.push({ ...base, error: (error as Error).message });
    }
  }
  return files;
}

/** Re-raises the event of a closed batch. Also what `closeBatch` ends with. */
export async function emitBatch(batch: AgentTelegramBatch, options: { force?: boolean } = {}): Promise<AgentizTelegramBatchPayload> {
  const chat = await AgentTelegramChat.findOne({ where: { chatId: batch.chatId } });
  const payload: AgentizTelegramBatchPayload = { ...batchPayload(batch, chat?.title ?? null), ...(options.force ? { force: true as const } : {}) };
  emitAgentizEvent(AGENTIZ_TELEGRAM_BATCH, payload);
  return payload;
}

/**
 * «force» on a batch that joined an existing task: it is detached from that task and raised again,
 * marked so the task node makes a new task of it. Its files were removed when it joined (or were
 * never kept, being known already), so they are fetched from Telegram once more — `file_id` stays
 * valid for the bot that received it.
 */
export async function forceBatch(batch: AgentTelegramBatch): Promise<AgentizTelegramBatchPayload> {
  await fs.promises.rm(path.join(telegramFilesRoot(), batch.id), { recursive: true, force: true }).catch(() => {});
  const files = await downloadFiles(batch);
  await batch.update({ files, taskId: null });
  return emitBatch(batch, { force: true });
}

export async function closeBatch(batch: AgentTelegramBatch): Promise<AgentizTelegramBatchPayload | null> {
  try {
    const files = await downloadFiles(batch);
    // Written before the emit: the event is what a graph reads the files back by.
    await batch.update({ status: 'closed', closedAt: new Date(), files });
  } catch (error) {
    await batch.update({ status: 'failed', closedAt: new Date(), error: (error as Error).message });
    console.error(`[app-agentiz-telegram] batch ${batch.id} failed to close:`, error);
    return null;
  }
  return emitBatch(batch);
}

/** Closes every batch whose window is over. Exported for tests and for a manual "close now". */
export async function closeDueBatches(now: Date = new Date()): Promise<number> {
  const due = await AgentTelegramBatch.findAll({
    where: { status: 'open', closesAt: { [Op.lte]: now } },
    order: [['closesAt', 'ASC']],
    limit: 50,
  });
  for (const batch of due) {
    // Through the chat's queue: a message for this chat being appended right now must land either
    // fully before the close or in the next batch.
    await serializedPerChat(batch.chatId, () => closeBatch(batch));
  }
  return due.length;
}

/**
 * Downloaded files are a staging area. `agentiz.telegram.task` removes a batch's directory itself
 * once the task has adopted the files; this only collects what no flow ever picked up.
 */
const FILE_RETENTION_MS = 3 * 24 * 3_600_000;

export async function pruneOldFiles(now: Date = new Date()): Promise<void> {
  const old = await AgentTelegramBatch.findAll({
    where: { status: 'closed', closedAt: { [Op.lt]: new Date(now.getTime() - FILE_RETENTION_MS) } },
    attributes: ['id'],
    limit: 200,
  });
  for (const batch of old) {
    await fs.promises.rm(path.join(telegramFilesRoot(), batch.id), { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// the sweeper
// ---------------------------------------------------------------------------

const SWEEP_KEY = Symbol.for('agentiz.telegram.sweeper');
const SWEEP_INTERVAL_MS = 15_000;

interface SweeperState { timer: NodeJS.Timeout | null; running: boolean; ticks: number }

function sweeper(): SweeperState {
  const holder = globalThis as unknown as Record<symbol, SweeperState>;
  holder[SWEEP_KEY] ??= { timer: null, running: false, ticks: 0 };
  return holder[SWEEP_KEY];
}

export function startSweeper(): void {
  const state = sweeper();
  if (state.timer) return;
  const tick = async () => {
    if (state.running) return;
    state.running = true;
    try {
      await closeDueBatches();
      state.ticks += 1;
      // Once an hour is plenty for housekeeping.
      if (state.ticks % 240 === 1) await pruneOldFiles();
    } catch (error) {
      console.error('[app-agentiz-telegram] sweep failed:', error);
    } finally {
      state.running = false;
    }
  };
  state.timer = setInterval(() => void tick(), SWEEP_INTERVAL_MS);
  state.timer.unref?.();
  // Whatever was left open across a restart closes now, not 15s from now.
  void tick();
}

export function stopSweeper(): void {
  const state = sweeper();
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
}
