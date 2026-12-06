import type { AdminizerRouteMiddleware } from '@nodeknit/app-adminizer';
import { guardProject, panelActor, requestAccessCache, requirePanelUser } from '../../app-agentiz/lib/access/panelGuard';
import { projectIdsForUser } from '../../app-agentiz/lib/access/projectAccess';
import { PROJECT_TOKENS } from '../../app-agentiz/lib/access/tokens';
import { AgentTelegramChat } from '../models/AgentTelegramChat';
import { TelegramService } from '../services/TelegramService';

/**
 * `/dashboard/agentiz-telegram?_method=…` — what the trigger node's config form reads and writes.
 *
 * Guards itself like every panel route here (`adminizerMiddlewares` run before Adminizer's
 * policies): a session, then the project token — reading chats needs `read`, issuing a code that
 * links a chat to a project needs `projectConfigure`, the same token that edits the project's
 * workflows.
 */
const ROUTE = '/agentiz-telegram';

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function chatView(chat: AgentTelegramChat) {
  return {
    chatId: chat.chatId,
    projectId: chat.projectId,
    title: chat.title,
    chatType: chat.chatType,
    isActive: chat.isActive,
    linkedBy: chat.linkedBy,
    linkedAt: chat.updatedAt,
    lastMessageAt: chat.lastMessageAt,
  };
}

export const telegramPanelRoutes: AdminizerRouteMiddleware[] = [
  {
    route: ROUTE,
    method: 'get',
    handler: async (req, res) => {
      if (!requirePanelUser(req, res)) return undefined;
      const method = str(req.query._method);

      if (method === 'getChats') {
        const projectId = str(req.query.projectId);
        if (projectId && !await guardProject(req, res, projectId, PROJECT_TOKENS.read)) return undefined;
        const visible = projectId
          ? [projectId]
          : await projectIdsForUser(panelActor(req), PROJECT_TOKENS.read, requestAccessCache(req));
        const chats = await AgentTelegramChat.findAll({ where: { projectId: visible }, order: [['createdAt', 'ASC']] });
        return res.json({ data: chats.map(chatView) });
      }

      if (method === 'getStatus') {
        // Bot-level facts only (configured? which username?) — nothing project-scoped, no token.
        const status = await TelegramService.status();
        return res.json({
          data: { configured: status.configured, username: status.username, link: status.link, warnings: status.warnings },
        });
      }

      return res.status(404).json({ message: `unknown _method "${method}"` });
    },
  },
  {
    route: ROUTE,
    method: 'post',
    handler: async (req, res) => {
      if (!requirePanelUser(req, res)) return undefined;
      const method = str(req.query._method ?? req.body?._method);

      if (method === 'createLinkCode') {
        const projectId = str(req.body?.projectId ?? req.query.projectId);
        if (!projectId) return res.status(400).json({ message: 'projectId is required' });
        if (!await guardProject(req, res, projectId, PROJECT_TOKENS.projectConfigure)) return undefined;
        try {
          const user = req.user as { login?: string; fullName?: string } | undefined;
          return res.json({ data: await TelegramService.createLinkCode(projectId, user?.fullName ?? user?.login ?? 'panel') });
        } catch (error) {
          return res.status(400).json({ message: (error as Error).message });
        }
      }

      return res.status(404).json({ message: `unknown _method "${method}"` });
    },
  },
];
