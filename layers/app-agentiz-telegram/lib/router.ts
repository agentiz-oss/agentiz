import express from 'express';
import type { Request, Response } from 'express';
import { secretMatches } from './bot';
import { handleUpdate } from './updates';

/**
 * `POST /api/agentiz/telegram/v1/webhook` — where Telegram delivers updates.
 *
 * Authentication is the `X-Telegram-Bot-Api-Secret-Token` header carrying the secret we gave
 * `setWebhook`; the body itself is not signed, so the global JSON parser app-manager installs is
 * fine here (unlike the signed repository webhooks, which need raw bytes).
 *
 * Anything accepted answers 200 even if handling failed: a non-200 makes Telegram re-deliver the
 * same update, which for a broken handler means the same failure forever and a growing backlog that
 * holds up every later message.
 */
export function createTelegramRouter(): express.Router {
  const router = express.Router();
  router.use(express.json({ limit: '2mb' }));

  router.post('/webhook', async (req: Request, res: Response) => {
    if (!await secretMatches(req.get('x-telegram-bot-api-secret-token'))) {
      return res.status(401).json({ ok: false });
    }
    const update = req.body;
    if (!update || typeof update !== 'object') return res.status(200).json({ ok: true });
    try {
      const outcome = await handleUpdate(update as Record<string, unknown>);
      if (outcome !== 'appended' && outcome !== 'ignored_unlinked') {
        console.log(`[app-agentiz-telegram] update ${String((update as any).update_id)}: ${outcome}`);
      }
    } catch (error) {
      console.error(`[app-agentiz-telegram] update ${String((update as any).update_id)} failed:`, error);
    }
    return res.status(200).json({ ok: true });
  });

  return router;
}
