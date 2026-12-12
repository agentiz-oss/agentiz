import fs from 'fs';
import path from 'path';
import type { NodeContext, NodeDocumentation, NodeResult, NodeTypeDefinition, TriggerBindingContext } from '@nodeknit/app-workflow';
import { trackDetachedWork } from '../../app-agentiz/lib/detachedWork';
import { storeAttachmentFile } from '../../app-agentiz/lib/taskAttachments';
import { AgentTaskService } from '../../app-agentiz/services/AgentTaskService';
import { AgentTelegramBatch } from '../models/AgentTelegramBatch';
import { continuationBlock } from './continuation';
import { findExistingTask, isClosedForWork, linksOf, saysMore, type ExistingTask, type RememberedFile } from './existingTask';
import { AgentTaskComment } from '../../app-agentiz/models/AgentTaskComment';
import { AgentTelegramThread } from '../models/AgentTelegramThread';
import { batchFileDiskPath, batchText, batchTitle, claimWindow, DEFAULT_WINDOW_MINUTES, releaseWindow, telegramFilesRoot } from './batches';
import { api } from './bot';
import { TELEGRAM_FILE_MAX_BYTES } from './telegramApi';
import { AGENTIZ_TELEGRAM_BATCH, AGENTIZ_TELEGRAM_QUESTION, type AgentizTelegramBatchPayload, type AgentizTelegramQuestionPayload } from './events';
import { telegramSendNode } from './sendNode';
import { telegramAskNode } from './askNode';
import { taskMediaNode } from './mediaNode';

/**
 * Two nodes: a trigger on a closed batch, and "make a task of it".
 *
 * Contributed through the `workflowNodes` collection with type-only imports of app-workflow, same as
 * the core's nodes — with the engine absent these definitions are simply never read.
 */

function stringList(value: unknown): string[] {
  const items = Array.isArray(value) ? value.map((item) => String(item)) : String(value ?? '').split(/[,\n]/);
  return items.map((item) => item.trim()).filter(Boolean);
}

/** Idempotent per `listenerKey` — the engine may bind twice on startup (see the core's triggers). */
const boundTriggers = new Map<string, () => void>();

const triggerDocs: NodeDocumentation = {
  title: 'Триггер: сообщения из Telegram',
  keywords: ['telegram', 'телеграм', 'бот', 'чат', 'триггер'],
  locale: 'ru',
  body: `
## Когда срабатывает

Бот Agentiz собирает сообщения привязанного чата в **пачки**: первое сообщение открывает окно на
\`Окно, минут\` (по умолчанию ${DEFAULT_WINDOW_MINUTES}), всё пришедшее за это время попадает в
ту же пачку. Окно у чата одно: если чат слушают несколько узлов, действует самое короткое. Когда окно закрылось, бот скачивает
файлы (видео, фото, документы до 20 МБ) и поднимает событие \`agentiz.telegram.batch\` — на нём
и срабатывает этот триггер.

Сам бот задач не создаёт: что сделать с пачкой, решает граф. Обычно следующий узел — «Задача из
Telegram».

## Что в \`payload\`

\`projectId\`, \`batchId\`, \`chatId\`, \`chatTitle\`, \`title\` (первая строка текста),
\`text\` (все сообщения с авторами и временем), \`messageCount\`, \`fileCount\`, \`authors\`.

## Как привязать чат

В форме узла: «Подключить новый чат» выдаёт одноразовый код. Через MCP то же самое —
\`agentiz.manageTelegram {action:"createLinkCode", projectId}\`. Бот отвечает в чате «Код
подтверждён», и чат появляется в списке. Пустой список чатов в узле значит «все чаты проекта», так
что новый чат начинает работать сразу, без правки графа.
Ссылка \`t.me/<бот>?startgroup=<код>\` сама добавит бота в выбранную группу; либо добавьте бота
вручную и отправьте в чат \`/link@<бот> <код>\`. Для групп у бота должен быть выключен privacy
mode (@BotFather → /setprivacy → Disable) — иначе он видит только команды. В канал бота добавляют
администратором и публикуют код постом.
`,
};

export const telegramTriggerNode: NodeTypeDefinition = {
  type: 'agentiz.telegram.trigger',
  name: 'Сообщения из Telegram',
  description: 'Срабатывает, когда закрылась пачка сообщений привязанного Telegram-чата (окно задаётся в узле)',
  ui: { module: '/dashboard/modules/AgentizTelegramTriggerForm.js' },
  docs: triggerDocs,
  category: 'Agentiz',
  kind: 'trigger',
  ports: { inputs: 0, outputs: ['out'] },
  configSchema: {
    type: 'object',
    properties: {
      projectId: {
        type: 'string',
        title: 'Проект (id)',
        description: 'Пусто = любой проект. Обычно указан: у разных проектов разные чаты',
      },
      chatIds: {
        type: 'string',
        title: 'Чаты (Telegram id)',
        description: 'Через запятую. Пусто = любой чат, привязанный к проекту',
      },
      windowMinutes: {
        type: 'number',
        title: 'Окно, минут',
        description: `Сколько собирать сообщения в одну пачку с первого сообщения. По умолчанию ${DEFAULT_WINDOW_MINUTES}`,
      },
    },
  },
  trigger: {
    bind(ctx: TriggerBindingContext): void {
      const projectId = String(ctx.config.projectId ?? '').trim();
      const chatIds = new Set(stringList(ctx.config.chatIds));
      const minutes = Number(ctx.config.windowMinutes ?? NaN);
      claimWindow(ctx.listenerKey, {
        projectId,
        chatIds: [...chatIds],
        windowMs: (Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_WINDOW_MINUTES) * 60_000,
      });
      boundTriggers.get(ctx.listenerKey)?.();
      const off = ctx.eventBus.on(AGENTIZ_TELEGRAM_BATCH, (raw) => {
        const payload = raw as AgentizTelegramBatchPayload | undefined;
        if (!payload || typeof payload.batchId !== 'string') return;
        if (projectId && payload.projectId !== projectId) return;
        if (chatIds.size > 0 && !chatIds.has(payload.chatId)) return;
        void trackDetachedWork(ctx.fire({ payload })).catch((error) => {
          console.error(`[app-agentiz-telegram] workflow trigger ${ctx.listenerKey} failed to start:`, error);
        });
      });
      boundTriggers.set(ctx.listenerKey, off);
    },
    unbind(ctx: TriggerBindingContext): void {
      releaseWindow(ctx.listenerKey);
      boundTriggers.get(ctx.listenerKey)?.();
      boundTriggers.delete(ctx.listenerKey);
    },
  },
};

const taskDocs: NodeDocumentation = {
  title: 'Задача из Telegram',
  keywords: ['telegram', 'задача', 'создать задачу', 'видео'],
  locale: 'ru',
  body: `
## Что делает

Заводит задачу из пачки, которую принёс триггер «Сообщения из Telegram»: название — первая строка
текста (или шаблон из настроек), описание — все сообщения с авторами и временем, а скачанные файлы
становятся **вложениями задачи** — агент получит их в папке \`task-files\`.

Пачка запоминает созданную задачу: второй проход того же события (повторный \`refire\`) не заведёт
вторую.

## Ответ в чат

## Повторы

Новая задача **не** создаётся, если сообщение относится к существующей: в тексте есть \`#5\`, \`№5\`
или «к задаче 5»; прислан тот же файл (по id Telegram или по хешу содержимого); повторилась ссылка
(голый домен не в счёт). Новое (файлы, слова) уходит в ту задачу комментарием, в отменённую — молча,
без запуска разбора. Узел выходит в порт **attached**; обычно к нему ничего не подключают.
Тот же файл или ссылка после того, как задачу **отменили**, — уже новая задача: «всё ещё не сделано».

Ошиблись — ответьте на сообщение бота «Такой файл уже есть…» словом \`force\` (или «форс»,
«принудительно»): бот заново скачает файлы той пачки и поднимет её ещё раз с \`payload.force\`, а
этот узел заведёт из неё отдельную задачу и выйдет в **out**, как обычно.

С включённым «Ответить в чат» бот отвечает на первое сообщение пачки: «Задача №N создана: …».

**Номер** — сквозной по проекту (у задач из Telegram), он же в начале названия: «№12 · Не закрывается
шторка». Файлы из пачки переходят во вложения задачи, их временная копия после этого удаляется.
Ошибка отправки ответа задачу не отменяет.

## Дальше

\`payload.taskId\` — новая задача, так что за узлом можно сразу ставить «Пайплайн». Если задачи
надо копить и делать пачками — ничего не ставьте: их подберёт отдельный флоу с узлом «Пачка задач».
`,
};

/**
 * The next free number in the batch's project. The unique index is the arbiter: two batches racing
 * for the same number cannot both keep it, and the loser simply takes the next one.
 */
export async function assignNumber(batch: AgentTelegramBatch): Promise<number> {
  if (batch.number) return batch.number;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const max = await AgentTelegramBatch.max<number, AgentTelegramBatch>('number', { where: { projectId: batch.projectId } });
    const candidate = (Number(max) || 0) + 1;
    try {
      await batch.update({ number: candidate });
      return candidate;
    } catch (error) {
      if (attempt === 7) throw error;
    }
  }
  throw new Error('unreachable');
}

/**
 * The batch belongs to a task that exists: only what is new goes into it — files it does not have,
 * words as a comment. The comment wakes the triage again, except on a cancelled task.
 */
async function addToTask(ctx: NodeContext, batch: AgentTelegramBatch, existing: ExistingTask): Promise<void> {
  const { task, known } = existing;
  const messages = batch.messages ?? [];
  const added: string[] = [];
  const remembered: RememberedFile[] = [];
  let failed = false;
  for (const file of batch.files ?? []) {
    const uniqueId = messages.find((message) => message.messageId === file.messageId)?.media?.fileUniqueId;
    remembered.push({ fileUniqueId: uniqueId, sha256: file.sha256 });
    if (!file.storagePath || (uniqueId && known.has(uniqueId)) || (file.sha256 && known.has(file.sha256))) continue;
    try {
      const stored = await storeAttachmentFile({
        taskId: task.id,
        fileName: file.fileName,
        mimeType: file.mimeType,
        filePath: batchFileDiskPath(file.storagePath),
        maxBytes: TELEGRAM_FILE_MAX_BYTES,
        uploadedById: null,
        uploadedByName: 'telegram',
      });
      added.push(stored.fileName);
    } catch (error) {
      failed = true;
      ctx.logger.warn(`[agentiz.telegram.task] файл «${file.fileName}» не приложен: ${(error as Error).message}`);
    }
  }
  await batch.update({ taskId: task.id });

  const text = messages.map((message) => message.text).filter(Boolean).join('\n');
  const closed = isClosedForWork(task);
  const news = added.length > 0 || saysMore(text);
  if (news) {
    await AgentTaskComment.create({
      taskId: task.id,
      authorKind: 'human',
      authorName: messages[0]?.from ?? 'telegram',
      authorId: null,
      runId: null,
      body: [`Дополнение из Telegram (${messages[0]?.from ?? ''}):`, text || '(без текста)', added.length ? `Файлы: ${added.join(', ')}` : ''].filter(Boolean).join('\n\n'),
      origin: 'local',
      externalId: null,
      externalUrl: null,
      externalCreatedAt: null,
      meta: {
        kind: 'telegram.reply', chatId: batch.chatId, messageId: messages[0]?.messageId, files: remembered,
        links: linksOf(messages.flatMap((message) => [message.text, ...(message.links ?? [])]).join('\n')),
        ...(closed ? { silent: true } : {}),
      },
    } as any);
  }
  if (!failed) await fs.promises.rm(path.join(telegramFilesRoot(), batch.id), { recursive: true, force: true }).catch(() => {});

  if (ctx.config.reply !== false) {
    const name = existing.number ? `№${existing.number}` : `«${task.title}»`;
    const what = existing.why === 'file' ? 'Такой файл уже есть' : existing.why === 'link' ? 'Эта ссылка уже была' : 'Это дополнение';
    const tail = (closed ? 'Задача закрыта, в работу не берётся.' : news ? 'Добавил в неё, новую не создаю.' : 'Новую не создаю.')
      + ' Нужна отдельная задача — ответьте на это сообщение словом force.';
    try {
      const client = await api();
      const sent = await client?.sendMessage(batch.chatId, `${what} — задача ${name}. ${tail}`, messages[0]?.messageId);
      if (sent?.message_id) {
        await AgentTelegramThread.create({ chatId: batch.chatId, messageId: sent.message_id, taskId: task.id, kind: 'duplicate', text: batch.id, answeredAt: null });
      }
    } catch (error) {
      ctx.logger.warn(`[agentiz.telegram.task] ответ в чат не отправлен: ${(error as Error).message}`);
    }
  }
  ctx.logger.info(`[agentiz.telegram.task] пачка ${batch.id} → существующая задача ${task.id} (${existing.why}), новых файлов ${added.length}`);
}

export const telegramTaskNode: NodeTypeDefinition = {
  type: 'agentiz.telegram.task',
  name: 'Задача из Telegram',
  description: 'Заводит задачу из пачки сообщений: текст в описание, видео и фото во вложения',
  docs: taskDocs,
  category: 'Agentiz',
  kind: 'server',
  // `attached` usually has no edge: the comment it wrote is what starts the next round.
  ports: { inputs: 1, outputs: ['out', 'attached'] },
  configSchema: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        title: 'Название',
        description: 'Шаблон не нужен: пусто = первая строка сообщений. Иначе — этот текст, к нему добавится первая строка',
      },
      tags: {
        type: 'string',
        title: 'Теги',
        description: 'Через запятую. По умолчанию «telegram» — по нему задачи потом соберёт «Пачка задач»',
      },
      reply: {
        type: 'boolean',
        title: 'Ответить в чат',
        description: 'Бот ответит на первое сообщение пачки, что задача создана. По умолчанию включено',
        default: true,
      },
    },
  },
  executor: {
    async execute(ctx: NodeContext): Promise<NodeResult> {
      const payload = (ctx.msg.payload as Partial<AgentizTelegramBatchPayload> & Record<string, unknown>) ?? {};
      const batchId = String(payload.batchId ?? '');
      if (!batchId) throw new Error('agentiz.telegram.task: в msg.payload нет batchId — узел ставится после триггера Telegram');
      const batch = await AgentTelegramBatch.findByPk(batchId);
      if (!batch) throw new Error(`agentiz.telegram.task: пачка ${batchId} не найдена`);

      if (batch.taskId) {
        ctx.logger.info(`[agentiz.telegram.task] пачка ${batchId} уже стала задачей ${batch.taskId}`);
        // No number of its own: this batch joined an older task.
        return {
          msg: { ...ctx.msg, payload: { ...payload, taskId: batch.taskId, projectId: batch.projectId } },
          ...(batch.number ? {} : { output: 'attached' }),
        };
      }

      // A reply to a published task is a new task on purpose: the file or the «#N» in it must not glue it back.
      const continues = (batch.messages ?? []).find((message) => message.continuesTaskId)?.continuesTaskId;
      const existing = payload.force || continues ? null : await findExistingTask(batch);
      if (existing) {
        await addToTask(ctx, batch, existing);
        return {
          msg: { ...ctx.msg, payload: { ...payload, taskId: existing.task.id, projectId: batch.projectId } },
          output: 'attached',
        };
      }

      const prefix = String(ctx.config.title ?? '').trim();
      const firstLine = batchTitle(batch.messages ?? []);
      const plainTitle = (prefix ? `${prefix}: ${firstLine}` : firstLine).slice(0, 240);
      const number = await assignNumber(batch);
      const title = `№${number} · ${plainTitle}`;
      const tags = ctx.config.tags === undefined ? ['telegram'] : stringList(ctx.config.tags);
      const header = payload.chatTitle ? `Из Telegram-чата «${payload.chatTitle}» (задача №${number}).` : `Из Telegram (задача №${number}).`;
      const created = await AgentTaskService.create(
        {
          projectId: batch.projectId,
          title,
          description: `${header}\n\n${continues ? `${await continuationBlock(continues)}\n\n### Новая просьба\n\n` : ''}${batchText(batch.messages ?? [], batch.files)}`,
          tags,
        },
        { id: null, name: 'telegram' },
      );
      const taskId = String(created.id ?? '');
      if (!taskId) throw new Error('agentiz.telegram.task: задача создана без id');
      // Recorded before the files: a crash halfway leaves a task with fewer files, never two tasks.
      await batch.update({ taskId });

      let attached = 0;
      for (const file of batch.files ?? []) {
        if (!file.storagePath) continue;
        try {
          // Moved, not read: a video from a local Bot API may be up to 2 GB.
          await storeAttachmentFile({
            taskId,
            fileName: file.fileName,
            mimeType: file.mimeType,
            filePath: batchFileDiskPath(file.storagePath),
            maxBytes: TELEGRAM_FILE_MAX_BYTES,
            uploadedById: null,
            uploadedByName: 'telegram',
          });
          attached += 1;
        } catch (error) {
          ctx.logger.warn(`[agentiz.telegram.task] файл «${file.fileName}» не приложен: ${(error as Error).message}`);
        }
      }

      if (ctx.config.reply !== false) {
        const first = batch.messages?.[0];
        try {
          const client = await api();
          const sent = await client?.sendMessage(
            batch.chatId,
            `Задача №${number} создана: ${plainTitle}\n\nОтветьте на это сообщение, чтобы дополнить задачу.`,
            first?.messageId,
          );
          if (sent?.message_id) {
            await AgentTelegramThread.create({ chatId: batch.chatId, messageId: sent.message_id, taskId, kind: 'created', text: plainTitle, answeredAt: null });
          }
        } catch (error) {
          ctx.logger.warn(`[agentiz.telegram.task] ответ в чат не отправлен: ${(error as Error).message}`);
        }
      }

      // The staged copies were only a hand-over: the task owns its own now. Removed only when every
      // file made it across — a partial adoption keeps the rest for the sweeper.
      const staged = (batch.files ?? []).filter((file) => file.storagePath).length;
      if (staged > 0 && attached === staged) {
        await fs.promises.rm(path.join(telegramFilesRoot(), batch.id), { recursive: true, force: true }).catch(() => {});
        await batch.update({ files: (batch.files ?? []).map((file) => (file.storagePath ? { ...file, storagePath: undefined, removed: true } : file)) });
      }

      ctx.logger.info(`[agentiz.telegram.task] пачка ${batchId} → задача №${number} (${taskId}), файлов ${attached}`);
      return {
        msg: {
          ...ctx.msg,
          payload: { ...payload, taskId, projectId: batch.projectId, title, taskNumber: number, attachedFiles: attached },
        },
      };
    },
  },
};

const questionDocs: NodeDocumentation = {
  title: 'Триггер: вопрос боту в Telegram',
  keywords: ['telegram', 'вопрос', 'бот', 'упоминание', 'ассистент'],
  locale: 'ru',
  body: `
## Когда срабатывает

Когда в привязанном чате **упомянули бота** (\`@<бот> какие задачи ещё висят?\`) или ответили
(reply) на его ответ. Такое сообщение — вопрос к боту: в пачку правок оно не попадает и задачей
само не становится. Одно упоминание без текста бот пропускает.

## Что в \`payload\`

\`projectId\`, \`chatId\`, \`messageId\`, \`text\` (вопрос без упоминания), \`title\` (первая
строка), \`from\`, \`date\`. Для ответа на ответ бота ещё \`previousAnswer\` (что бот сказал) и
\`previousTaskId\`.

## Как ответить

Обычно: «Создать задачу» с текстом вопроса → «Пайплайн», агент которого читает проект через
Agent API → «Написать в Telegram» с \`{{payload.summary}}\`, «Ответом на сообщение» и веткой
\`answer\` — тогда ответ на ответ бота снова придёт сюда.
`,
};

export const telegramQuestionTriggerNode: NodeTypeDefinition = {
  type: 'agentiz.telegram.question',
  name: 'Вопрос боту в Telegram',
  description: 'Срабатывает, когда бота упомянули в чате проекта или ответили на его ответ',
  docs: questionDocs,
  category: 'Agentiz',
  kind: 'trigger',
  ports: { inputs: 0, outputs: ['out'] },
  configSchema: {
    type: 'object',
    properties: {
      projectId: { type: 'string', title: 'Проект (id)', description: 'Пусто = любой проект (не рекомендуется)' },
      chatIds: { type: 'string', title: 'Чаты', description: 'id через запятую; пусто = все чаты проекта' },
    },
  },
  trigger: {
    bind(ctx: TriggerBindingContext): void {
      const projectId = String(ctx.config.projectId ?? '').trim();
      const chatIds = new Set(stringList(ctx.config.chatIds));
      boundTriggers.get(ctx.listenerKey)?.();
      const off = ctx.eventBus.on(AGENTIZ_TELEGRAM_QUESTION, (raw) => {
        const payload = raw as AgentizTelegramQuestionPayload | undefined;
        if (!payload || typeof payload.chatId !== 'string') return;
        if (projectId && payload.projectId !== projectId) return;
        if (chatIds.size > 0 && !chatIds.has(payload.chatId)) return;
        void trackDetachedWork(ctx.fire({ payload })).catch((error) => {
          console.error(`[app-agentiz-telegram] workflow trigger ${ctx.listenerKey} failed to start:`, error);
        });
      });
      boundTriggers.set(ctx.listenerKey, off);
    },
    unbind(ctx: TriggerBindingContext): void {
      boundTriggers.get(ctx.listenerKey)?.();
      boundTriggers.delete(ctx.listenerKey);
    },
  },
};

export const telegramWorkflowNodes: NodeTypeDefinition[] = [
  telegramTriggerNode, telegramTaskNode, telegramAskNode, taskMediaNode, telegramSendNode, telegramQuestionTriggerNode,
];
