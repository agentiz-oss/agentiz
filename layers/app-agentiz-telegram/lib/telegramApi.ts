/**
 * The handful of Bot API calls this layer makes, over plain `fetch`.
 *
 * No SDK: five methods and one file download do not justify a dependency that would also want to
 * own the update loop. Every call has a timeout, and a Bot API refusal (`ok: false`) is thrown as a
 * `TelegramApiError` carrying Telegram's own description — that text is what ends up in
 * `lastError` and in an MCP answer, and it is usually self-explanatory ("bot was kicked", "file is
 * too big").
 */

const API_BASE = process.env.AGENTIZ_TELEGRAM_API_BASE?.replace(/\/+$/, '') || 'https://api.telegram.org';
const CALL_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;

export class TelegramApiError extends Error {
  constructor(message: string, readonly code: number | null = null) {
    super(message);
  }
}

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TelegramMessageEntity {
  type: 'text_mention' | 'bold';
  offset: number;
  length: number;
  user?: { id: number };
}

export interface TelegramChat {
  id: number;
  type: string;
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
}

export interface TelegramWebhookInfo {
  url: string;
  pending_update_count: number;
  last_error_date?: number;
  last_error_message?: string;
  allowed_updates?: string[];
}

/** Masks the token inside any text — an error message from `fetch` may carry the full URL. */
export function redactToken(text: string, token: string | null | undefined): string {
  if (!token) return text;
  return text.split(token).join('<token>');
}

export class TelegramApi {
  constructor(private readonly token: string) {}

  async call<T>(method: string, body: Record<string, unknown> = {}): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${API_BASE}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
    } catch (error) {
      throw new TelegramApiError(`${method}: ${redactToken((error as Error).message, this.token)}`);
    }
    let parsed: { ok?: boolean; result?: T; description?: string; error_code?: number } = {};
    try {
      parsed = await response.json() as typeof parsed;
    } catch {
      throw new TelegramApiError(`${method}: HTTP ${response.status}, ответ не JSON`, response.status);
    }
    if (!parsed.ok) {
      throw new TelegramApiError(`${method}: ${parsed.description ?? `HTTP ${response.status}`}`, parsed.error_code ?? response.status);
    }
    return parsed.result as T;
  }

  getMe(): Promise<TelegramUser> {
    return this.call('getMe');
  }

  setWebhook(url: string, secretToken: string, allowedUpdates: string[]): Promise<boolean> {
    return this.call('setWebhook', { url, secret_token: secretToken, allowed_updates: allowedUpdates });
  }

  deleteWebhook(): Promise<boolean> {
    return this.call('deleteWebhook', {});
  }

  getWebhookInfo(): Promise<TelegramWebhookInfo> {
    return this.call('getWebhookInfo');
  }

  /** `entities` are offsets in UTF-16 code units — the same unit as a JS string's `length`. */
  sendMessage(chatId: string | number, text: string, replyTo?: number, entities?: TelegramMessageEntity[]): Promise<{ message_id: number }> {
    return this.call('sendMessage', {
      chat_id: chatId,
      text,
      ...(entities?.length ? { entities } : {}),
      ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
      link_preview_options: { is_disabled: true },
    });
  }

  /**
   * Bytes of one file. The Bot API serves files up to 20 MB; above that `getFile` itself refuses
   * ("file is too big") and that refusal is what the caller records.
   */
  async download(fileId: string, maxBytes: number): Promise<Buffer> {
    const file = await this.call<{ file_path?: string; file_size?: number }>('getFile', { file_id: fileId });
    if (!file.file_path) throw new TelegramApiError('getFile: Telegram не отдал путь к файлу');
    if (file.file_size && file.file_size > maxBytes) {
      throw new TelegramApiError(`файл ${Math.ceil(file.file_size / 1024 / 1024)} МБ больше лимита ${Math.floor(maxBytes / 1024 / 1024)} МБ`);
    }
    let response: Response;
    try {
      response = await fetch(`${API_BASE}/file/bot${this.token}/${file.file_path}`, {
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
    } catch (error) {
      throw new TelegramApiError(`download: ${redactToken((error as Error).message, this.token)}`);
    }
    if (!response.ok) throw new TelegramApiError(`download: HTTP ${response.status}`, response.status);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      throw new TelegramApiError(`файл ${Math.ceil(buffer.length / 1024 / 1024)} МБ больше лимита`);
    }
    return buffer;
  }
}
