import type { TelegramBatchMessage } from '../models/AgentTelegramBatch';
import type { TelegramMessageEntity } from './telegramApi';

/**
 * How the bot addresses a person in a chat: `@username` when they have one, otherwise their name
 * as a `text_mention` (Telegram notifies them all the same), otherwise the name as plain text —
 * a batch collected before the sender's id was kept. The mention goes **first** in the message so
 * its offset is 0 whatever the rest says; `prefix` is that mention plus ", ".
 */
export function mentionOf(message: Pick<TelegramBatchMessage, 'from' | 'fromUserId' | 'fromUsername'> | undefined | null): {
  prefix: string;
  entities: TelegramMessageEntity[];
} {
  if (!message) return { prefix: '', entities: [] };
  const name = String(message.from ?? '').replace(/ \(переслано от .*\)$/, '').trim();
  if (message.fromUsername) return { prefix: `@${message.fromUsername}, `, entities: [] };
  if (message.fromUserId && name) {
    return { prefix: `${name}, `, entities: [{ type: 'text_mention', offset: 0, length: name.length, user: { id: message.fromUserId } }] };
  }
  return { prefix: name ? `${name}, ` : '', entities: [] };
}

/** `{{payload.a.b}}` / `{{a.b}}` over the msg, as text; an unknown path is empty. Nothing is evaluated. */
export function renderTemplate(template: unknown, msg: unknown): string {
  return String(template ?? '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, path: string) => {
    let current: unknown = msg;
    for (const key of path.split('.')) {
      if (current === null || current === undefined || typeof current !== 'object') return '';
      current = (current as Record<string, unknown>)[key];
    }
    if (current === null || current === undefined) return '';
    return typeof current === 'object' ? JSON.stringify(current) : String(current);
  });
}

/** Telegram refuses a text over 4096 characters; cut with a visible mark rather than fail. */
export function fitMessage(text: string, limit = 4000): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 20).trimEnd()}\n\n… (обрезано)`;
}
