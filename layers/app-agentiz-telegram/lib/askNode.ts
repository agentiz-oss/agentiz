import type { NodeContext, NodeDocumentation, NodeResult, NodeTypeDefinition } from '@nodeknit/app-workflow';
import { AgentTask } from '../../app-agentiz/models/AgentTask';
import { AgentTelegramBatch } from '../models/AgentTelegramBatch';
import { AgentTelegramThread } from '../models/AgentTelegramThread';
import { api } from './bot';
import { mentionOf } from './mention';

/**
 * «Спросить в Telegram»: the clarifying question goes back to the chat the task came from, as a
 * reply to its first message, and the task waits under a text status. The answer is a Telegram
 * reply to the bot's message — `updates.ts` turns that into a comment in the task thread, which is
 * what raises the next round (`agentiz.task.commented`).
 */

const DEFAULT_WAITING_TEXT = 'ждём уточнения';

const docs: NodeDocumentation = {
  title: 'Спросить в Telegram',
  keywords: ['telegram', 'уточнение', 'вопрос', 'чат'],
  locale: 'ru',
  body: `
## Что делает

Отправляет вопрос в Telegram-чат, из которого пришла задача (\`msg.payload.taskId\`), ответом на
первое сообщение пачки, и ставит задаче текстовый статус «ждём уточнения». Обычно стоит на выходе
**fail** пайплайна разбора: там \`payload.verdictReason\` — то, что агенту непонятно.

## Как приходит ответ

Человек отвечает в Telegram **ответом (reply) на сообщение бота**. Бот кладёт ответ комментарием в
задачу (с файлами, если они были) и подтверждает в чате. Комментарий поднимает событие «в задаче
написали комментарий» — на нём строится следующий круг разбора. Обычное сообщение в чат без reply
станет новой задачей, а не ответом.

## Пустой вопрос

Если вопроса нет (\`Вопрос\` и \`verdictReason\` пусты), узел спрашивает общими словами, что
именно имелось в виду.
`,
};

export const telegramAskNode: NodeTypeDefinition = {
  type: 'agentiz.telegram.ask',
  name: 'Спросить в Telegram',
  description: 'Задаёт уточняющий вопрос в чате, откуда пришла задача; ответ reply вернётся в задачу комментарием',
  docs,
  category: 'Agentiz',
  kind: 'server',
  ports: { inputs: 1, outputs: ['out'] },
  configSchema: {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        title: 'Вопрос',
        description: 'Шаблон. Пусто = {{payload.verdictReason}} — то, что агент разбора счёл непонятным',
      },
      waitingText: {
        type: 'string',
        title: 'Статус задачи',
        description: `Текстовый статус на время ожидания. По умолчанию «${DEFAULT_WAITING_TEXT}»`,
      },
    },
  },
  executor: {
    async execute(ctx: NodeContext): Promise<NodeResult> {
      const payload = (ctx.msg.payload as Record<string, unknown> | undefined) ?? {};
      const taskId = String(payload.taskId ?? '');
      if (!taskId) throw new Error('agentiz.telegram.ask: в msg.payload нет taskId');
      const task = await AgentTask.findByPk(taskId);
      if (!task) throw new Error(`agentiz.telegram.ask: задача ${taskId} не найдена`);
      const batch = await AgentTelegramBatch.findOne({ where: { taskId } });
      if (!batch) throw new Error(`agentiz.telegram.ask: задача ${taskId} пришла не из Telegram — спросить негде`);

      const template = String(ctx.config.question ?? '').trim();
      const rendered = template
        ? template.replace(/\{\{\s*payload\.([\w.]+)\s*\}\}/g, (_m, key: string) => String(payload[key] ?? ''))
        : String(payload.verdictReason ?? '');
      const question = rendered.trim() || 'Что именно имелось в виду? Опишите, пожалуйста, подробнее, что должно получиться.';
      // Addressed to whoever brought the task: in a busy chat a question to nobody is read by nobody.
      const { prefix, entities } = mentionOf(batch.messages?.[0]);
      const text = `${prefix}❓ уточнение по задаче «${task.title}»\n\n${question}\n\nОтветьте на это сообщение (reply) — ответ попадёт в задачу.`;

      const client = await api();
      if (!client) throw new Error('agentiz.telegram.ask: токен бота не задан');
      const firstMessageId = batch.messages?.[0]?.messageId;
      const sent = await client.sendMessage(batch.chatId, text, firstMessageId, entities);
      await AgentTelegramThread.create({
        chatId: batch.chatId, messageId: sent.message_id, taskId, kind: 'question', text: question, answeredAt: null,
      });
      const waitingText = String(ctx.config.waitingText ?? '').trim() || DEFAULT_WAITING_TEXT;
      await task.update({ workflowStatus: waitingText.slice(0, 250), workflowStatusAt: new Date() });

      ctx.logger.info(`[agentiz.telegram.ask] задача ${taskId}: вопрос отправлен в чат ${batch.chatId}`);
      return { msg: { ...ctx.msg, payload: { ...payload, question, workflowStatus: waitingText } } };
    },
  },
};
