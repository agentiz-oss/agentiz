import type { NodeContext, NodeDocumentation, NodeResult, NodeTypeDefinition } from '@nodeknit/app-workflow';
import { AgentTelegramChat } from '../models/AgentTelegramChat';
import { AgentTelegramThread } from '../models/AgentTelegramThread';
import { api } from './bot';
import { fitMessage, renderTemplate } from './mention';
import { closeInboxRequests, openInboxRequest } from './inbox';

/**
 * «Написать в Telegram»: one text from the graph into the project's chat — a release notice, the
 * bot's answer to a question. Where it goes is decided by the payload, not by a chat id typed into
 * the graph: `payload.chatId` (the chat a question or a batch came from) wins, otherwise every
 * active chat linked to the project. With `reply` it answers `payload.messageId`.
 *
 * `thread` records the sent message in `agentiz_telegram_threads` against `payload.taskId`, which
 * is what makes a Telegram reply to it mean something: `note` — the reply becomes a comment in that
 * task, `answer` — the reply is a follow-up question to the bot.
 */

const docs: NodeDocumentation = {
  title: 'Написать в Telegram',
  keywords: ['telegram', 'сообщение', 'чат', 'уведомление', 'ответ'],
  locale: 'ru',
  body: `
## Что делает

Отправляет \`Текст\` в Telegram-чат проекта. Текст — шаблон: \`{{payload.summary}}\`,
\`{{payload.url}}\`, \`{{vars.<имя>}}\` подставляются перед отправкой.

## Куда

- если в \`payload\` есть \`chatId\` (событие пришло из чата: вопрос боту, пачка) — в этот чат;
- иначе во все активные чаты проекта (\`payload.projectId\` или \`Проект\`).

С галочкой «Ответом на сообщение» бот отвечает на \`payload.messageId\` — так ответ на вопрос стоит
под самим вопросом.

## Ветка разговора

«Ветка» записывает отправленное сообщение за задачей \`payload.taskId\`:

- \`note\` — ответ (reply) человека на это сообщение станет комментарием в задаче;
- \`answer\` — ответ на это сообщение станет новым вопросом боту, с этим разговором в контексте;
- пусто — ответы на это сообщение ничего не значат.

## Выход

Один — **out**; \`payload.sentMessageIds\` — id отправленных сообщений. Чат, который отказал,
пишется в журнал и не роняет процесс.
`,
};

/** The text under «**Heading:**», up to the next such heading or the verdict marker. */
export function sectionOf(summary: string, heading: string): string {
  const start = summary.indexOf(`**${heading}:**`);
  if (start < 0) return '';
  const rest = summary.slice(start + heading.length + 5);
  const end = rest.search(/\n\s*(\*\*[^*\n]+:\*\*|AGENTIZ_VERDICT)/);
  return (end < 0 ? rest : rest.slice(0, end)).replace(/\*\*|`/g, '').trim();
}

export const telegramSendNode: NodeTypeDefinition = {
  type: 'agentiz.telegram.send',
  name: 'Написать в Telegram',
  description: 'Отправляет текст-шаблон в чат проекта или ответом на сообщение',
  docs,
  category: 'Agentiz',
  kind: 'server',
  ports: { inputs: 1, outputs: ['out'] },
  configSchema: {
    type: 'object',
    required: ['text'],
    properties: {
      text: { type: 'string', title: 'Текст', description: 'Шаблон: {{payload.…}}, {{vars.…}}' },
      section: {
        type: 'string', title: 'Раздел ответа агента',
        description: 'Имя раздела «**Имя:**» из payload.summary — он будет в {{payload.section}}. Раздела нет — ничего не отправляется',
      },
      projectId: { type: 'string', title: 'Проект (id)', description: 'Если в payload нет ни chatId, ни projectId' },
      reply: { type: 'boolean', title: 'Ответом на сообщение', description: 'Ответить на payload.messageId', default: false },
      inboxCategory: { type: 'string', title: 'Заявка во «Входящие»', description: 'Если задано — сообщение ещё и заявка во «Входящих» в этой группе («Застряло: публикация»). Пока одна открыта, повтор только обновляет её текст' },
      closeInboxCategory: { type: 'string', title: 'Закрыть заявки', description: 'Закрывает открытые заявки этой группы (то, что застряло, прошло)' },
      thread: { type: 'string', title: 'Ветка', enum: ['', 'note', 'answer', 'published'], description: 'Что значит ответ на это сообщение (нужен payload.taskId; для published — payload.sourceTaskIds: ответ заводит продолжение опубликованной задачи)' },
    },
  },
  executor: {
    async execute(ctx: NodeContext): Promise<NodeResult> {
      const payload = (ctx.msg.payload as Record<string, unknown> | undefined) ?? {};
      const heading = String(ctx.config.section ?? '').trim();
      const section = heading ? sectionOf(String(payload.summary ?? ''), heading) : '';
      if (heading && !section) {
        ctx.logger.warn(`[agentiz.telegram.send] в ответе агента нет раздела «${heading}»`);
        return { msg: ctx.msg };
      }
      const msg = heading ? { ...ctx.msg, payload: { ...payload, section } } : ctx.msg;
      const text = fitMessage(renderTemplate(ctx.config.text, msg).trim());
      if (!text) throw new Error('agentiz.telegram.send: пустой текст');
      const client = await api();
      if (!client) throw new Error('agentiz.telegram.send: токен бота не задан');

      let chatIds: string[];
      if (payload.chatId) {
        chatIds = [String(payload.chatId)];
      } else {
        const projectId = String(payload.projectId ?? ctx.config.projectId ?? '').trim();
        if (!projectId) throw new Error('agentiz.telegram.send: нет ни payload.chatId, ни projectId');
        chatIds = (await AgentTelegramChat.findAll({ where: { projectId, isActive: true } })).map((chat) => chat.chatId);
        if (chatIds.length === 0) ctx.logger.warn(`[agentiz.telegram.send] у проекта ${projectId} нет привязанных чатов`);
      }
      const replyTo = ctx.config.reply === true && Number.isFinite(Number(payload.messageId)) ? Number(payload.messageId) : undefined;
      const thread = String(ctx.config.thread ?? '').trim();
      const taskId = typeof payload.taskId === 'string' ? payload.taskId : '';
      const sourceTaskIds = Array.isArray(payload.sourceTaskIds) ? payload.sourceTaskIds.map(String).filter(Boolean) : [];

      // The inbox, beside the chat: stuck things are not only read where somebody happens to look.
      const projectOfMessage = String(payload.projectId ?? ctx.config.projectId ?? '').trim();
      const inboxCategory = String(ctx.config.inboxCategory ?? '').trim();
      const closeCategory = String(ctx.config.closeInboxCategory ?? '').trim();
      if (projectOfMessage && inboxCategory) {
        await openInboxRequest({
          projectId: projectOfMessage, taskId: taskId || null, key: `telegram.send:${inboxCategory}`, category: inboxCategory,
          title: text.split('\n')[0].slice(0, 200), text, askedBy: 'Процесс',
        });
      }
      if (projectOfMessage && closeCategory) await closeInboxRequests(projectOfMessage, `telegram.send:${closeCategory}`, 'Прошло само');

      const sentMessageIds: number[] = [];
      for (const chatId of chatIds) {
        try {
          const sent = await client.sendMessage(chatId, text, replyTo);
          sentMessageIds.push(sent.message_id);
          if (thread === 'published' && sourceTaskIds.length > 0) {
            // A message about several finished tasks: the reply picks one of them (updates.ts).
            await AgentTelegramThread.create({ chatId, messageId: sent.message_id, taskId: sourceTaskIds[sourceTaskIds.length - 1], kind: thread, text: sourceTaskIds.join(','), answeredAt: null });
          } else if (thread && taskId) {
            await AgentTelegramThread.create({ chatId, messageId: sent.message_id, taskId, kind: thread, text: text.slice(0, 2000), answeredAt: null });
          }
        } catch (error) {
          ctx.logger.warn(`[agentiz.telegram.send] чат ${chatId}: ${(error as Error).message}`);
        }
      }
      return { msg: { ...ctx.msg, payload: { ...payload, sentMessageIds } } };
    },
  },
};
