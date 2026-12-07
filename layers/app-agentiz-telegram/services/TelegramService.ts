import { AgentProject } from '../../app-agentiz/models/AgentProject';
import { AgentTelegramBatch } from '../models/AgentTelegramBatch';
import { AgentTelegramBot } from '../models/AgentTelegramBot';
import { AgentTelegramChat } from '../models/AgentTelegramChat';
import { batchPayload, closeBatch, emitBatch, forceBatch, serializedPerChat } from '../lib/batches';
import { BOT_ROW_ID, botRow, ensureWebhook, envToken, publicOrigin, resolveToken, WEBHOOK_PATH } from '../lib/bot';
import { TelegramApi } from '../lib/telegramApi';
import { createLinkCode } from '../lib/updates';
import { ffmpegAvailable } from '../lib/media';
import { AgentMediaSettings } from '../models/AgentMediaSettings';
import { MEDIA_ROW_ID, saveTranscribeSettings, transcribeConfig } from '../lib/transcribe';

/**
 * Everything MCP (and later the panel) does with the bot. The token is write-only: nothing here
 * returns it, only whether one is set and where it came from.
 */
export class TelegramService {
  static async status(): Promise<Record<string, unknown>> {
    const { token, source } = await resolveToken();
    const row = await AgentTelegramBot.findByPk(BOT_ROW_ID);
    let webhook: Record<string, unknown> | null = null;
    if (token) {
      try {
        const info = await new TelegramApi(token).getWebhookInfo();
        webhook = {
          url: info.url,
          pendingUpdates: info.pending_update_count,
          lastErrorAt: info.last_error_date ? new Date(info.last_error_date * 1000).toISOString() : null,
          lastError: info.last_error_message ?? null,
          allowedUpdates: info.allowed_updates ?? null,
        };
      } catch (error) {
        webhook = { error: (error as Error).message };
      }
    }
    const expectedUrl = publicOrigin() ? `${publicOrigin()}${WEBHOOK_PATH}` : null;
    const warnings: string[] = [];
    if (!token) warnings.push('Токен не задан — бот выключен');
    if (!expectedUrl) warnings.push('AGENTIZ_PUBLIC_URL не задан — вебхук поставить некуда');
    if (token && expectedUrl && webhook && webhook.url !== expectedUrl) {
      warnings.push(`Вебхук смотрит не на этот сервер (${String(webhook.url || 'не задан')}) — выполните setupWebhook`);
    }
    if (source === 'environment' && row?.token) {
      warnings.push('В базе тоже сохранён токен, но действует AGENTIZ_TELEGRAM_BOT_TOKEN из окружения');
    }
    return {
      configured: Boolean(token),
      tokenSource: source,
      username: row?.username ?? null,
      link: row?.username ? `https://t.me/${row.username}` : null,
      expectedWebhookUrl: expectedUrl,
      webhook,
      webhookSetAt: row?.webhookSetAt ?? null,
      lastUpdateAt: row?.lastUpdateAt ?? null,
      updateCount: row?.updateCount ?? 0,
      lastError: row?.lastError ?? null,
      chats: await AgentTelegramChat.count({ where: { isActive: true } }),
      media: await TelegramService.mediaStatus(),
      warnings,
    };
  }

  /** Stores the token, proves it with `getMe` first, then registers the webhook. */
  static async setToken(token: string | null): Promise<Record<string, unknown>> {
    const row = await botRow();
    if (token === null) {
      await row.update({ token: null, username: null, botUserId: null });
      return TelegramService.status();
    }
    const value = token.trim();
    if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(value)) throw new Error('Это не похоже на токен бота (ожидается вида 123456:ABC…)');
    const me = await new TelegramApi(value).getMe();
    await row.update({ token: value, username: me.username ?? null, botUserId: String(me.id), lastError: null });
    const result: Record<string, unknown> = {};
    if (envToken()) {
      result.warning = 'Токен сохранён, но AGENTIZ_TELEGRAM_BOT_TOKEN в окружении его перекрывает';
    } else if (publicOrigin()) {
      try {
        await ensureWebhook();
      } catch (error) {
        result.webhookError = (error as Error).message;
      }
    }
    return { ...result, ...(await TelegramService.status()) };
  }

  /** Speech-to-text and ffmpeg: what the «Разбор видео» node will be able to do. No key in the answer. */
  static async mediaStatus(): Promise<Record<string, unknown>> {
    const config = await transcribeConfig();
    const row = await AgentMediaSettings.findByPk(MEDIA_ROW_ID);
    return {
      ffmpeg: await ffmpegAvailable(),
      transcription: { configured: Boolean(config.apiKey), keySource: config.keySource, model: config.model, baseUrl: config.baseUrl, language: config.language },
      lastError: row?.lastError ?? null,
    };
  }

  static async setTranscription(values: { apiKey?: string | null; model?: string | null; baseUrl?: string | null; language?: string | null }): Promise<Record<string, unknown>> {
    if (typeof values.apiKey === 'string' && values.apiKey.trim().length < 20) throw new Error('apiKey слишком короткий');
    if (typeof values.baseUrl === 'string' && values.baseUrl && !/^https?:\/\//.test(values.baseUrl)) throw new Error('baseUrl должен начинаться с http(s)://');
    await saveTranscribeSettings(values);
    return TelegramService.mediaStatus();
  }

  static async setupWebhook(): Promise<Record<string, unknown>> {
    await ensureWebhook();
    return TelegramService.status();
  }

  static async createLinkCode(projectId: string, createdBy: string | null): Promise<Record<string, unknown>> {
    const row = await AgentTelegramBot.findByPk(BOT_ROW_ID);
    const code = await createLinkCode(projectId, createdBy);
    const username = row?.username ?? null;
    return {
      code: code.code,
      projectId,
      expiresAt: code.expiresAt,
      groupLink: username ? `https://t.me/${username}?startgroup=${code.code}` : null,
      command: username ? `/link@${username} ${code.code}` : `/link ${code.code}`,
      howTo: [
        'Группа: откройте groupLink и выберите чат — Telegram добавит бота и сам отправит код.',
        'Или добавьте бота в чат вручную и отправьте туда command.',
        'Канал: добавьте бота администратором и опубликуйте command постом.',
        'Для групп у бота должен быть выключен privacy mode: @BotFather → /setprivacy → Disable.',
        'Бот ответит в чате «Код подтверждён»; чат появится в agentiz.telegram {view:"chats"}.',
        'Узел agentiz.telegram.trigger с этим projectId и пустыми chatIds начнёт получать его сообщения сразу.',
      ],
    };
  }

  static async listChats(projectId?: string): Promise<Record<string, unknown>> {
    const chats = await AgentTelegramChat.findAll({
      where: projectId ? { projectId } : {},
      order: [['createdAt', 'ASC']],
    });
    const projects = new Map(
      (await AgentProject.findAll({ where: { id: [...new Set(chats.map((chat) => chat.projectId))] } }))
        .map((project) => [project.id, project.slug]),
    );
    return {
      count: chats.length,
      items: chats.map((chat) => ({ ...chat.toJSON(), projectSlug: projects.get(chat.projectId) ?? null })),
    };
  }

  static async linkChat(chatId: string, projectId: string): Promise<Record<string, unknown>> {
    const project = await AgentProject.findByPk(projectId);
    if (!project) throw new Error(`Проект ${projectId} не найден`);
    const [chat] = await AgentTelegramChat.findOrCreate({
      where: { chatId },
      defaults: { chatId, projectId, title: null, chatType: null, linkedBy: 'mcp', isActive: true, lastMessageAt: null },
    });
    await chat.update({ projectId, isActive: true });
    return chat.toJSON();
  }

  static async unlinkChat(chatId: string): Promise<Record<string, unknown>> {
    const chat = await AgentTelegramChat.findOne({ where: { chatId } });
    if (!chat) throw new Error(`Чат ${chatId} не привязан`);
    await chat.destroy();
    return { unlinked: chatId };
  }

  static async listBatches(input: { projectId?: string; chatId?: string; limit?: number }): Promise<Record<string, unknown>> {
    const where: Record<string, unknown> = {};
    if (input.projectId) where.projectId = input.projectId;
    if (input.chatId) where.chatId = input.chatId;
    const batches = await AgentTelegramBatch.findAll({
      where,
      order: [['createdAt', 'DESC']],
      limit: Math.min(Math.max(input.limit ?? 20, 1), 100),
    });
    return {
      count: batches.length,
      items: batches.map((batch) => ({
        id: batch.id,
        status: batch.status,
        projectId: batch.projectId,
        chatId: batch.chatId,
        openedAt: batch.openedAt,
        closesAt: batch.closesAt,
        closedAt: batch.closedAt,
        taskId: batch.taskId,
        error: batch.error,
        files: batch.files,
        preview: batchPayload(batch, null),
      })),
    };
  }

  /** Closes an open batch now (instead of waiting out the window), or re-raises a closed one. */
  static async fireBatch(batchId: string, options: { force?: boolean } = {}): Promise<Record<string, unknown>> {
    const batch = await AgentTelegramBatch.findByPk(batchId);
    if (!batch) throw new Error(`Пачка ${batchId} не найдена`);
    // The same as «force» answered in the chat: detached from the task it joined, files fetched again.
    if (options.force) {
      if (batch.status !== 'closed') throw new Error(`force — только для закрытой пачки, эта в статусе ${batch.status}`);
      return { closed: false, forced: true, payload: await forceBatch(batch) };
    }
    if (batch.status === 'open') {
      const payload = await serializedPerChat(batch.chatId, () => closeBatch(batch));
      return { closed: true, payload };
    }
    if (batch.status !== 'closed') throw new Error(`Пачка в статусе ${batch.status} — поднимать нечего`);
    return { closed: false, payload: await emitBatch(batch) };
  }
}
