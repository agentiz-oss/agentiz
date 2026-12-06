import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import type { ExternalRef, NodeContext, NodeDocumentation, NodeTypeDefinition, WorkflowMsg } from '@nodeknit/app-workflow';
import { trackDetachedWork } from '../../app-agentiz/lib/detachedWork';
import { workflowEngine } from '../../app-agentiz/lib/workflow/engineBridge';
import { AgentTask } from '../../app-agentiz/models/AgentTask';
import { attachmentDiskPath, deleteAttachment, listTaskAttachments, storeAttachment } from '../../app-agentiz/lib/taskAttachments';
import { AgentTelegramBatch } from '../models/AgentTelegramBatch';
import { AgentTelegramChat } from '../models/AgentTelegramChat';
import { AgentTelegramThread } from '../models/AgentTelegramThread';
import { api } from './bot';
import type { TelegramMessageEntity } from './telegramApi';
import { cleanup, extractMedia, mediaKindOf, SILENCE_DB } from './media';
import { noteTranscribeError, transcribe, transcribeConfig } from './transcribe';

/**
 * «Разбор видео»: for every video/voice attachment of the task — frames, a storyboard sheet and the
 * transcript of its sound, attached back to the task, with the transcript also written into the
 * description (that is what the agent's prompt is made of).
 *
 * Derived files are named after their source (`<name>-storyboard.jpg`, `<name>-frame-01.jpg`,
 * `<name>-transcript.txt`), which is also how a second pass knows a file is already done: the node
 * is idempotent, so the comment round can run it again after a reply brought a new video.
 */

const DERIVED = /-(storyboard\.jpg|frame-\d+\.jpg|transcript\.txt)$/;
const DESCRIPTION_LIMIT = 60_000;

function baseName(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, '') || 'media';
}

const docs: NodeDocumentation = {
  title: 'Разбор видео',
  keywords: ['видео', 'ffmpeg', 'раскадровка', 'расшифровка', 'аудио', 'голосовое', 'transcribe'],
  locale: 'ru',
  body: `
## Что делает

Для каждого **видео** и **голосового/аудио** во вложениях задачи (\`msg.payload.taskId\`):

1. ffmpeg достаёт кадры — примерно по одному на 2–3 секунды, от 3 до 12 — и собирает их в одну
   **раскадровку** (\`<имя>-storyboard.jpg\`), плюс отдельные кадры (\`<имя>-frame-NN.jpg\`);
2. отделяет звук (моно, 16 кГц) и отдаёт его на **расшифровку**;
3. прикладывает кадры и \`<имя>-transcript.txt\` к задаче — оригинал остаётся на месте — и
   дописывает расшифровку в описание задачи, чтобы агент прочитал её в промпте.

Повторный проход ничего не дублирует: уже разобранный файл пропускается.

## Что хранится

Оригинал видео — самая тяжёлая часть, поэтому после успешного разбора он **удаляется**, а в описание
пишется, где его найти: чат, автор, время и (для супергрупп и каналов) ссылка на сообщение.
Остаются кадры, раскадровка и расшифровка — на видео в 15 секунд это около полумегабайта. Настройка
«Оставить оригинал видео» отключает удаление. Если разбор не удался, оригинал не трогается.

## Тишина

У записи экрана без микрофона есть аудиодорожка, но она беззвучна. Модель расшифровки на тишине
выдумывает фразы, поэтому узел сначала измеряет громкость и при тишине расшифровку не заказывает.

Если задача пришла из Telegram, бот **отвечает на сообщение с этим видео**, отмечает отправителя
(\`@username\`, а без него — упоминание по имени) и просит рассказать словами, что происходит и что
должно получиться. Ответ reply на это сообщение ложится в задачу комментарием, как ответ на
«Спросить в Telegram». Флоу при этом не останавливается: разбор идёт дальше по кадрам, а в описании
задачи остаётся пометка, что вопрос задан. Настройка «Спрашивать, если нет звука» отключает вопрос.

## Расшифровка

Сервис — в настройке установки, не в графе: \`agentiz.manageTelegram {action:"setTranscription",
apiKey, model?, baseUrl?, language?}\`. По умолчанию OpenAI \`gpt-4o-transcribe\`; подойдёт любой
сервис с API OpenAI \`/audio/transcriptions\`. Без ключа узел всё равно делает кадры, а в описание
пишет, что расшифровки нет.

## Выход

Один — **out**. \`payload.mediaCount\` — сколько файлов разобрано, \`payload.transcript\` —
все расшифровки подряд (пусто, если медиа не было), \`payload.askedAboutSound\` — бот задал в чате
вопрос про видео без звука. Ошибка одного файла — предупреждение в журнале
и строка в описании, а не упавший флоу.
`,
};


/** Waits for the engine to park the flow, then runs the work and hands the result back. */
async function finishLater(ref: string, work: () => Promise<WorkflowMsg>): Promise<void> {
  // dispatch() returns before the engine records `waiting_external`; completing earlier than that
  // would be "unknown ref" and the flow would wait forever.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const engine = workflowEngine();
  let outcome: { msg?: WorkflowMsg; output?: string; error?: string };
  try {
    outcome = { msg: await work(), output: 'out' };
  } catch (error) {
    outcome = { error: `Разбор видео: ${(error as Error).message}` };
  }
  try {
    await engine?.completeExternal(ref, outcome);
  } catch (error) {
    console.error(`[app-agentiz-telegram] failed to continue the flow after ${ref}:`, error);
  }
}

/**
 * Where the original of a video can still be found once its bytes are deleted: the Telegram message
 * it came in. A `t.me/c/…` link exists only for supergroups and channels (chat id `-100…`); a basic
 * group has no message links, so there the reference is the chat's name and the sender's time.
 */
export async function originalReference(taskId: string, fileName: string): Promise<string> {
  const batch = await AgentTelegramBatch.findOne({ where: { taskId } });
  const file = batch?.files?.find((item) => item.fileName === fileName);
  const message = batch?.messages?.find((item) => item.messageId === file?.messageId);
  if (!batch || !message) return 'оригинал удалён после разбора';
  const chat = await AgentTelegramChat.findOne({ where: { chatId: batch.chatId } });
  const where = chat?.title ? `чат «${chat.title}»` : 'Telegram-чат';
  const link = batch.chatId.startsWith('-100') ? ` — https://t.me/c/${batch.chatId.slice(4)}/${message.messageId}` : '';
  return `оригинал удалён после разбора, он остался в Telegram: ${where}, ${message.from}, ${message.date.slice(11, 16)} UTC${link}`;
}

/**
 * A video with no sound is a task whose words are missing: the frames show *where*, never *what is
 * wrong*. So the bot asks the sender, as a reply to that very message and with a mention — in a
 * busy chat an unaddressed question is read by nobody. The answer travels the same way as one to
 * `agentiz.telegram.ask` (a reply → a comment → the next round). Returns false when there is
 * nobody to ask: the task did not come from Telegram, or the bot has no token.
 */
export async function askAboutSilence(taskId: string, fileNames: string[], logger: NodeContext['logger']): Promise<boolean> {
  const batch = await AgentTelegramBatch.findOne({ where: { taskId } });
  if (!batch || fileNames.length === 0) return false;
  const client = await api();
  if (!client) return false;
  const task = await AgentTask.findByPk(taskId);
  const files = fileNames.map((name) => batch.files?.find((item) => item.fileName === name));
  const messageId = files.find(Boolean)?.messageId ?? batch.messages?.[0]?.messageId;
  const message = batch.messages?.find((item) => item.messageId === messageId);

  // A mention goes first so its offset is 0 whatever the rest of the text says.
  let mention = '';
  const entities: TelegramMessageEntity[] = [];
  if (message?.fromUsername) {
    mention = `@${message.fromUsername}`;
  } else if (message?.fromUserId) {
    mention = message.from.replace(/ \(переслано от .*\)$/, '') || 'автор';
    entities.push({ type: 'text_mention', offset: 0, length: mention.length, user: { id: message.fromUserId } });
  } else if (message?.from) {
    mention = message.from.replace(/ \(переслано от .*\)$/, '');
  }
  const what = fileNames.length > 1 ? 'в этих видео нет звука' : 'в видео нет звука';
  const title = task ? ` к задаче «${task.title}»` : '';
  const question = 'Расскажите, пожалуйста, подробнее: что происходит на видео и что должно получиться?';
  const opening = mention ? `${mention}, ${what}` : what[0].toUpperCase() + what.slice(1);
  const text = `${opening}${title} — по кадрам не понять, что именно не так.\n\n${question}\n\n`
    + 'Ответьте на это сообщение (reply) — ответ попадёт в задачу.';
  const sent = await client.sendMessage(batch.chatId, text, messageId, entities);
  await AgentTelegramThread.create({
    chatId: batch.chatId, messageId: sent.message_id, taskId, kind: 'question', text: `${what}. ${question}`, answeredAt: null,
  });
  logger.info(`[agentiz.task.media] задача ${taskId}: нет звука — вопрос отправлен в чат ${batch.chatId}`);
  return true;
}

export async function analyze(
  ctx: Pick<NodeContext, 'msg' | 'logger'>,
  options: { keepOriginal?: boolean; askOnSilence?: boolean } = {},
): Promise<WorkflowMsg> {
  const payload = (ctx.msg.payload as Record<string, unknown> | undefined) ?? {};
  const taskId = String(payload.taskId ?? '');
  if (!taskId) throw new Error('agentiz.task.media: в msg.payload нет taskId');
  const task = await AgentTask.findByPk(taskId);
  if (!task) throw new Error(`agentiz.task.media: задача ${taskId} не найдена`);

  const attachments = await listTaskAttachments(taskId);
  const names = new Set(attachments.map((item) => item.fileName));
  const sources = attachments.filter((item) => !DERIVED.test(item.fileName) && mediaKindOf(item.fileName, item.mimeType));
  const config = await transcribeConfig();
  const sections: string[] = [];
  const transcripts: string[] = [];
  /** Videos whose sound carries no words — what the bot asks the sender about. */
  const soundless: string[] = [];
  let processed = 0;

  for (const source of sources) {
    const base = baseName(source.fileName);
    if (names.has(`${base}-transcript.txt`) || names.has(`${base}-storyboard.jpg`)) continue;
    const kind = mediaKindOf(source.fileName, source.mimeType)!;
    let media;
    try {
      media = await extractMedia(attachmentDiskPath(source), kind);
    } catch (error) {
      ctx.logger.warn(`[agentiz.task.media] ${source.fileName}: ffmpeg — ${(error as Error).message}`);
      sections.push(`## Разбор «${source.fileName}»\n\nНе удалось разобрать файл: ${(error as Error).message.split('\n')[0]}`);
      continue;
    }
    try {
      const attach = async (file: string, fileName: string, mimeType: string) => storeAttachment({
        taskId, fileName, mimeType, content: await fs.promises.readFile(file), uploadedById: null, uploadedByName: 'разбор видео',
      });
      if (media.storyboard) await attach(media.storyboard, `${base}-storyboard.jpg`, 'image/jpeg');
      for (const [index, frame] of media.frames.entries()) {
        await attach(frame, `${base}-frame-${String(index + 1).padStart(2, '0')}.jpg`, 'image/jpeg');
      }

      let transcript = '';
      let transcriptNote = '';
      if (!media.audio) {
        transcriptNote = 'звука в файле нет';
        if (kind === 'video') soundless.push(source.fileName);
      } else if (media.maxVolumeDb !== null && media.maxVolumeDb < SILENCE_DB) {
        // Sent as is, a speech model answers silence with a confident invention (it once "heard"
        // a Spanish phrase in a screen recording with no microphone) — so it is never asked.
        transcriptNote = 'звук есть, но это тишина (запись без микрофона)';
        soundless.push(source.fileName);
      } else if (!config.apiKey) {
        transcriptNote = 'расшифровка не настроена';
      } else {
        try {
          transcript = await transcribe(await fs.promises.readFile(media.audio), `${base}.mp3`, config);
          await noteTranscribeError(null);
          transcriptNote = transcript ? '' : 'речь не распознана';
        } catch (error) {
          transcriptNote = (error as Error).message;
          await noteTranscribeError(transcriptNote);
          ctx.logger.warn(`[agentiz.task.media] ${source.fileName}: ${transcriptNote}`);
        }
      }
      const transcriptFile = path.join(media.workDir, 'transcript.txt');
      await fs.promises.writeFile(transcriptFile, transcript || `(${transcriptNote})`);
      await attach(transcriptFile, `${base}-transcript.txt`, 'text/plain');

      const duration = media.duration ? `${Math.round(media.duration)} с` : 'длительность неизвестна';
      const lines = [`## Разбор «${source.fileName}» (${duration})`];
      if (media.frames.length > 0) {
        lines.push(`Кадров: ${media.frames.length}, раскадровка — \`${base}-storyboard.jpg\`, кадры — \`${base}-frame-NN.jpg\`.`);
      }
      lines.push(transcript ? `Расшифровка звука:\n\n> ${transcript.replace(/\n/g, '\n> ')}` : `Расшифровки нет: ${transcriptNote}.`);
      if (!options.keepOriginal) {
        // Frames, storyboard and transcript are what the agent works from; the original is the
        // heavy part and stays available in the chat. Deleted only now, after everything derived
        // was stored — a failure above leaves the original in place.
        lines.push(`Файл: ${await originalReference(taskId, source.fileName)}.`);
        await deleteAttachment(source);
      }
      sections.push(lines.join('\n\n'));
      if (transcript) transcripts.push(`«${source.fileName}»: ${transcript}`);
      processed += 1;
    } finally {
      await cleanup(media);
    }
  }

  let askedAboutSound = false;
  if (soundless.length > 0 && options.askOnSilence !== false) {
    try {
      askedAboutSound = await askAboutSilence(taskId, soundless, ctx.logger);
    } catch (error) {
      // The frames are already attached; a chat that refused the message must not cost the flow.
      ctx.logger.warn(`[agentiz.task.media] задача ${taskId}: не удалось спросить про звук — ${(error as Error).message}`);
    }
    if (askedAboutSound) sections.push('Звука в видео нет — автору в Telegram задан вопрос, что на нём происходит; ответ придёт комментарием.');
  }

  if (sections.length > 0) {
    const description = `${task.description ?? ''}\n\n${sections.join('\n\n')}`.trim().slice(0, DESCRIPTION_LIMIT);
    await task.update({ description });
  }
  ctx.logger.info(`[agentiz.task.media] задача ${taskId}: разобрано файлов ${processed} из ${sources.length}`);
  return { ...ctx.msg, payload: { ...payload, mediaCount: processed, transcript: transcripts.join('\n\n'), ...(askedAboutSound ? { askedAboutSound: true } : {}) } };
}

export const taskMediaNode: NodeTypeDefinition = {
  type: 'agentiz.task.media',
  name: 'Разбор видео',
  description: 'Из видео и голосовых задачи: раскадровка, кадры и расшифровка звука — во вложения и в описание',
  docs,
  category: 'Agentiz',
  kind: 'external',
  ports: { inputs: 1, outputs: ['out'] },
  configSchema: {
    type: 'object',
    properties: {
      keepOriginal: {
        type: 'boolean',
        title: 'Оставить оригинал видео',
        description: 'По умолчанию выключено: после разбора файл удаляется, в описании остаётся ссылка на сообщение в чате',
        default: false,
      },
      askOnSilence: {
        type: 'boolean',
        title: 'Спрашивать, если нет звука',
        description: 'Видео без звука или с тишиной: бот отвечает на сообщение с видео, отмечает отправителя и просит рассказать подробнее',
        default: true,
      },
    },
  },
  external: {
    /**
     * External, not a server node: ffmpeg plus a transcription round trip outlives the engine's
     * 30-second limit for in-process nodes. The work runs detached and continues the flow through
     * `completeExternal`, the way `agentiz.pipeline` waits for a worker. A restart in the middle
     * leaves the flow waiting — `agentiz.cancelWorkflowRun` clears it, and the node is idempotent,
     * so the next round redoes only what is missing.
     */
    async dispatch(ctx: NodeContext): Promise<ExternalRef> {
      const ref = `media:${randomUUID()}`;
      const keepOriginal = ctx.config.keepOriginal === true;
      const askOnSilence = ctx.config.askOnSilence !== false;
      void trackDetachedWork(finishLater(ref, () => analyze(ctx, { keepOriginal, askOnSilence })));
      return ref;
    },
  },

};
