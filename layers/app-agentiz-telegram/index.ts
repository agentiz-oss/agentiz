import { AbstractApp, AppManager, Collection } from '@nodeknit/app-manager';
import type { Migration } from '@nodeknit/app-manager';
import type { AdminizerRouteMiddleware } from '@nodeknit/app-adminizer';
import type { IMcpTool } from '@nodeknit/app-mcp';
import type { NodeTypeDefinition } from '@nodeknit/app-workflow';
import { migrations } from './migrations';
import { AgentMediaSettings, AgentTelegramBatch, AgentTelegramBot, AgentTelegramChat, AgentTelegramLinkCode, AgentTelegramThread } from './models';
import { ensureWebhook, publicOrigin, resolveToken, TELEGRAM_API_BASE } from './lib/bot';
import { startSweeper, stopSweeper } from './lib/batches';
import { telegramWorkflowEvents } from './lib/events';
import { telegramWorkflowNodes } from './lib/nodes';
import { telegramPanelRoutes } from './lib/panelRoutes';
import { createTelegramRouter } from './lib/router';
import { telegramMcpTools } from './mcp/telegramTools';
import { transcribe } from './lib/transcribe';
import { answerFromInbox } from './lib/inbox';
import { registerApprovalDecidedListener, unregisterApprovalDecidedListener } from '../app-agentiz/lib/approvalListeners';
import type { SpeechToTextProvider } from '../app-agentiz/lib/speechToText';

const APP_ID = 'app-agentiz-telegram';

/**
 * The installation's Telegram bot.
 *
 * One bot for the whole deployment; chats are linked to projects with a one-time code
 * (`agentiz.manageTelegram createLinkCode`). Messages of a linked chat are gathered into 5-minute
 * batches, and a closed batch is raised as `agentiz.telegram.batch` for workflows — the bot itself
 * creates nothing, the graph decides (`agentiz.telegram.task`).
 *
 * Optional in every direction: no token means the routes answer 401 and nothing is sent; no
 * `AGENTIZ_PUBLIC_URL` means no webhook can be registered and the status says so.
 */
export class AppAgentizTelegram extends AbstractApp {
  appId: string = APP_ID;
  name: string = 'App Agentiz Telegram';

  @Collection
  migrations: Migration[] = migrations.umzug;

  @Collection
  models: any[] = [AgentTelegramBot, AgentTelegramChat, AgentTelegramLinkCode, AgentTelegramBatch, AgentTelegramThread, AgentMediaSettings];

  @Collection
  events: any[] = telegramWorkflowEvents;

  @Collection
  workflowNodes: NodeTypeDefinition[] = telegramWorkflowNodes;

  @Collection
  mcpTools: IMcpTool[] = telegramMcpTools;

  /** The transcription service configured here (`setTranscription`) also reads voice answers. */
  @Collection
  speechToText: SpeechToTextProvider[] = [{ id: 'openai-transcriptions', transcribe: (audio, name) => transcribe(audio, name) }];

  /** What the trigger node's config form reads: the project's chats, and a fresh link code. */
  @Collection
  adminizerMiddlewares: AdminizerRouteMiddleware[] = telegramPanelRoutes;

  constructor(appManager: AppManager) {
    super(appManager);
  }

  async mount(): Promise<void> {
    // Root app, not the Adminizer prefix: Telegram authenticates with the webhook secret, not a session.
    this.appManager.app.use(TELEGRAM_API_BASE, createTelegramRouter());
    startSweeper();
    registerApprovalDecidedListener('agentiz-telegram', (approval, answer) => answerFromInbox(approval, answer));

    // Re-assert the webhook on every start: AGENTIZ_PUBLIC_URL may have changed, and a bot whose
    // webhook points elsewhere receives nothing with nothing logged. Out of band — Telegram being
    // slow must not hold the server's start.
    const { token, source } = await resolveToken();
    if (!token) {
      console.log(`[${APP_ID}] mounted; токен бота не задан — agentiz.manageTelegram setToken`);
      return;
    }
    if (!publicOrigin()) {
      console.warn(`[${APP_ID}] токен есть (${source}), но AGENTIZ_PUBLIC_URL не задан — вебхук не ставится`);
      return;
    }
    void ensureWebhook()
      .then(({ username, webhookUrl }) => console.log(`[${APP_ID}] @${username ?? '?'} принимает сообщения на ${webhookUrl}`))
      .catch((error) => console.error(`[${APP_ID}] вебхук не поставлен: ${(error as Error).message}`));
  }

  async unmount(): Promise<void> {
    stopSweeper();
    unregisterApprovalDecidedListener('agentiz-telegram');
  }
}

export default AppAgentizTelegram;
