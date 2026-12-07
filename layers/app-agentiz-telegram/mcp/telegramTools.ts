import type { IMcpTool } from '@nodeknit/app-mcp';
import { TelegramService } from '../services/TelegramService';

/**
 * The bot over MCP: one read tool for diagnosis, one action tool for everything that changes state.
 * The token is write-only — no answer here ever contains it.
 */

function objectParams(params: unknown): Record<string, unknown> {
  return params !== null && typeof params === 'object' && !Array.isArray(params) ? params as Record<string, unknown> : {};
}

function requiredString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  if (typeof value === 'number') return String(value);
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key}:string is required`);
  return value.trim();
}

const telegramTool: IMcpTool = {
  name: 'agentiz.telegram',
  group: 'agentiz',
  shortDescription: 'Telegram bot status, linked chats and message batches.',
  description: [
    'Read-only view of the installation\'s Telegram bot.',
    'view="status" (default): whether a token is set and from where, the bot username, the webhook Telegram has on record',
    '(url, pending updates, last delivery error) against the URL this server expects, and warnings.',
    'view="chats": chats linked to projects (optionally projectId).',
    'view="batches": recent 5-minute message batches (optionally projectId/chatId/limit) with status, files and the text a task would get.',
  ].join(' '),
  mode: 'protected',
  inputSchema: {
    type: 'object',
    properties: {
      view: { type: 'string', enum: ['status', 'chats', 'batches'] },
      projectId: { type: 'string' },
      chatId: { type: 'string' },
      limit: { type: 'integer', maximum: 100 },
    },
  },
  async handler(params) {
    const payload = objectParams(params);
    const view = String(payload.view ?? 'status');
    const projectId = typeof payload.projectId === 'string' && payload.projectId ? payload.projectId : undefined;
    if (view === 'chats') return TelegramService.listChats(projectId);
    if (view === 'batches') {
      return TelegramService.listBatches({
        projectId,
        chatId: payload.chatId === undefined ? undefined : String(payload.chatId),
        limit: typeof payload.limit === 'number' ? payload.limit : undefined,
      });
    }
    return TelegramService.status();
  },
};

const manageTelegramTool: IMcpTool = {
  name: 'agentiz.manageTelegram',
  group: 'agentiz-actions',
  shortDescription: 'Sets the bot token, registers the webhook, links chats to projects, fires batches.',
  description: [
    'Actions on the installation\'s Telegram bot.',
    'setToken {token} — checks it with getMe, stores it (write-only) and registers the webhook; token:null removes it.',
    'setupWebhook — (re)registers the webhook at AGENTIZ_PUBLIC_URL.',
    'createLinkCode {projectId} — a one-time code (30 min) plus a t.me startgroup link: whichever chat sends it gets linked to the project.',
    'linkChat {chatId, projectId} — link a chat by its Telegram id directly.',
    'unlinkChat {chatId}.',
    'fireBatch {batchId, force?} — close an open batch now, or re-raise the workflow event of a closed one; force: true does what «force» answered to the bot does — the batch leaves the task it joined as a repeat, its files are fetched again and it becomes a new task.',
    'setTranscription {apiKey?, model?, baseUrl?, language?} — speech-to-text for the «Разбор видео» node (OpenAI /audio/transcriptions shape; default gpt-4o-transcribe). apiKey is write-only; null clears a field.',
  ].join(' '),
  mode: 'protected',
  inputSchema: {
    type: 'object',
    required: ['action'],
    properties: {
      action: { type: 'string', enum: ['setToken', 'setupWebhook', 'createLinkCode', 'linkChat', 'unlinkChat', 'fireBatch', 'setTranscription'] },
      apiKey: { type: ['string', 'null'] },
      model: { type: ['string', 'null'] },
      baseUrl: { type: ['string', 'null'] },
      language: { type: ['string', 'null'] },
      token: { type: ['string', 'null'] },
      projectId: { type: 'string' },
      chatId: { type: 'string' },
      batchId: { type: 'string' },
      force: { type: 'boolean' },
      createdBy: { type: 'string' },
    },
  },
  async handler(params) {
    const payload = objectParams(params);
    switch (String(payload.action ?? '')) {
      case 'setToken':
        if (payload.token === null) return TelegramService.setToken(null);
        return TelegramService.setToken(requiredString(payload, 'token'));
      case 'setupWebhook':
        return TelegramService.setupWebhook();
      case 'createLinkCode':
        return TelegramService.createLinkCode(
          requiredString(payload, 'projectId'),
          typeof payload.createdBy === 'string' ? payload.createdBy : 'mcp',
        );
      case 'linkChat':
        return TelegramService.linkChat(requiredString(payload, 'chatId'), requiredString(payload, 'projectId'));
      case 'unlinkChat':
        return TelegramService.unlinkChat(requiredString(payload, 'chatId'));
      case 'fireBatch':
        return TelegramService.fireBatch(requiredString(payload, 'batchId'), { force: payload.force === true });
      case 'setTranscription': {
        const pick = (key: string) => (payload[key] === undefined ? undefined : payload[key] === null ? null : String(payload[key]));
        return TelegramService.setTranscription({ apiKey: pick('apiKey'), model: pick('model'), baseUrl: pick('baseUrl'), language: pick('language') });
      }
      default:
        throw new Error('action must be one of: setToken, setupWebhook, createLinkCode, linkChat, unlinkChat, fireBatch, setTranscription');
    }
  },
};

export const telegramMcpTools: IMcpTool[] = [telegramTool, manageTelegramTool];
