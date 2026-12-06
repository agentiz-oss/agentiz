import { randomBytes } from 'crypto';
import { AgentTelegramBot } from '../models/AgentTelegramBot';
import { TelegramApi } from './telegramApi';

/**
 * Where the bot's token comes from, and the webhook it is registered with.
 *
 * One bot per installation. `AGENTIZ_TELEGRAM_BOT_TOKEN` in the environment wins over the stored
 * row — the same rule app-manager settings follow — so a deployment can pin its bot in `.env` and
 * an MCP write then reports itself as shadowed instead of silently doing nothing.
 */

export const BOT_ROW_ID = 'default';
export const TELEGRAM_API_BASE = '/api/agentiz/telegram/v1';
export const WEBHOOK_PATH = `${TELEGRAM_API_BASE}/webhook`;
/** What we ask Telegram to deliver; anything else is never sent, so never has to be ignored. */
export const ALLOWED_UPDATES = ['message', 'channel_post', 'my_chat_member'];

export type TokenSource = 'environment' | 'database' | 'unset';

export function envToken(): string | null {
  const value = process.env.AGENTIZ_TELEGRAM_BOT_TOKEN?.trim();
  return value ? value : null;
}

export async function botRow(): Promise<AgentTelegramBot> {
  const [row] = await AgentTelegramBot.findOrCreate({
    where: { id: BOT_ROW_ID },
    defaults: { id: BOT_ROW_ID, token: null, webhookSecret: null, username: null, botUserId: null, webhookUrl: null, webhookSetAt: null, lastUpdateAt: null, lastError: null },
  });
  return row;
}

export async function resolveToken(): Promise<{ token: string | null; source: TokenSource }> {
  const fromEnv = envToken();
  if (fromEnv) return { token: fromEnv, source: 'environment' };
  const row = await AgentTelegramBot.findByPk(BOT_ROW_ID);
  return row?.token ? { token: row.token, source: 'database' } : { token: null, source: 'unset' };
}

export async function api(): Promise<TelegramApi | null> {
  const { token } = await resolveToken();
  return token ? new TelegramApi(token) : null;
}

/** Public origin from configuration only — a webhook URL must not depend on whichever request came in. */
export function publicOrigin(): string | null {
  const configured = process.env.AGENTIZ_PUBLIC_URL ?? process.env.PUBLIC_URL;
  return configured ? configured.replace(/\/+$/, '') : null;
}

/** Telegram allows `A-Za-z0-9_-`, 1–256 chars. */
function newSecret(): string {
  return randomBytes(24).toString('hex');
}

/**
 * Makes Telegram deliver to us: `getMe` (proves the token, learns the username) then `setWebhook`
 * with our secret. Idempotent; the secret is created once and kept, so a re-run does not invalidate
 * a delivery already in flight.
 */
export async function ensureWebhook(): Promise<{ username: string | null; webhookUrl: string }> {
  const client = await api();
  if (!client) throw new Error('Токен бота не задан: agentiz.manageTelegram {action:"setToken"} или AGENTIZ_TELEGRAM_BOT_TOKEN');
  const origin = publicOrigin();
  if (!origin) throw new Error('AGENTIZ_PUBLIC_URL не задан — Telegram некуда доставлять сообщения');

  const row = await botRow();
  try {
    const me = await client.getMe();
    const secret = row.webhookSecret ?? newSecret();
    const webhookUrl = `${origin}${WEBHOOK_PATH}`;
    await client.setWebhook(webhookUrl, secret, ALLOWED_UPDATES);
    await row.update({
      webhookSecret: secret,
      username: me.username ?? null,
      botUserId: String(me.id),
      webhookUrl,
      webhookSetAt: new Date(),
      lastError: null,
    });
    return { username: me.username ?? null, webhookUrl };
  } catch (error) {
    await row.update({ lastError: (error as Error).message });
    throw error;
  }
}

/** Constant-time-ish comparison is unnecessary for a 48-char random secret, but cheap. */
export async function secretMatches(header: unknown): Promise<boolean> {
  if (typeof header !== 'string' || !header) return false;
  const row = await AgentTelegramBot.findByPk(BOT_ROW_ID);
  const secret = row?.webhookSecret;
  if (!secret || secret.length !== header.length) return false;
  let diff = 0;
  for (let i = 0; i < secret.length; i += 1) diff |= secret.charCodeAt(i) ^ header.charCodeAt(i);
  return diff === 0;
}
