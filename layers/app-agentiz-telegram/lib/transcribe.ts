import { AgentMediaSettings } from '../models/AgentMediaSettings';

/**
 * Speech-to-text behind the «Разбор видео» node.
 *
 * One provider shape — OpenAI's `POST {baseUrl}/audio/transcriptions` (multipart `file` + `model`)
 * — because that is the de-facto standard several services speak; swapping the service is
 * `baseUrl` + `model`, never a graph edit. The key is write-only like the bot token.
 */

export const MEDIA_ROW_ID = 'default';
export const DEFAULT_TRANSCRIBE_MODEL = 'gpt-4o-transcribe';
export const DEFAULT_TRANSCRIBE_BASE = 'https://api.openai.com/v1';
const TIMEOUT_MS = 10 * 60_000;

export interface TranscribeConfig {
  apiKey: string | null;
  keySource: 'environment' | 'database' | 'unset';
  model: string;
  baseUrl: string;
  language: string | null;
}

export async function transcribeConfig(): Promise<TranscribeConfig> {
  const row = await AgentMediaSettings.findByPk(MEDIA_ROW_ID);
  const envKey = (process.env.AGENTIZ_TRANSCRIBE_API_KEY || process.env.OPENAI_API_KEY || '').trim();
  return {
    apiKey: envKey || row?.apiKey || null,
    keySource: envKey ? 'environment' : row?.apiKey ? 'database' : 'unset',
    model: process.env.AGENTIZ_TRANSCRIBE_MODEL || row?.model || DEFAULT_TRANSCRIBE_MODEL,
    baseUrl: (process.env.AGENTIZ_TRANSCRIBE_BASE_URL || row?.baseUrl || DEFAULT_TRANSCRIBE_BASE).replace(/\/+$/, ''),
    language: row?.language || null,
  };
}

export async function saveTranscribeSettings(values: {
  apiKey?: string | null;
  model?: string | null;
  baseUrl?: string | null;
  language?: string | null;
}): Promise<void> {
  const [row] = await AgentMediaSettings.findOrCreate({
    where: { id: MEDIA_ROW_ID },
    defaults: { id: MEDIA_ROW_ID, apiKey: null, model: null, baseUrl: null, language: null, lastError: null },
  });
  const patch: Record<string, unknown> = {};
  for (const key of ['apiKey', 'model', 'baseUrl', 'language'] as const) {
    if (values[key] !== undefined) patch[key] = values[key] === null ? null : String(values[key]).trim() || null;
  }
  await row.update({ ...patch, lastError: null });
}

export async function noteTranscribeError(message: string | null): Promise<void> {
  await AgentMediaSettings.update({ lastError: message }, { where: { id: MEDIA_ROW_ID } }).catch(() => {});
}

/** Text of an audio file, or throws with the provider's own message. */
export async function transcribe(audio: Buffer, fileName: string, config?: TranscribeConfig): Promise<string> {
  const settings = config ?? await transcribeConfig();
  if (!settings.apiKey) throw new Error('расшифровка не настроена: agentiz.manageTelegram {action:"setTranscription", apiKey}');
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(audio)], { type: 'audio/mpeg' }), fileName);
  form.append('model', settings.model);
  form.append('response_format', 'json');
  if (settings.language) form.append('language', settings.language);
  let response: Response;
  try {
    response = await fetch(`${settings.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${settings.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`расшифровка: ${(error as Error).message}`);
  }
  const raw = await response.text();
  if (!response.ok) {
    let message = raw.slice(0, 300);
    try { message = JSON.parse(raw)?.error?.message ?? message; } catch { /* not json */ }
    throw new Error(`расшифровка: HTTP ${response.status} ${message}`);
  }
  try {
    return String(JSON.parse(raw).text ?? '').trim();
  } catch {
    return raw.trim();
  }
}
