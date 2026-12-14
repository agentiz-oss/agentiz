import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import cors from 'cors';
import type { Model, Sequelize } from 'sequelize';
import { readBodyWithLimit } from '../../app-agentiz/lib/taskAttachments';
import { UploadOffsetError } from '../../app-agentiz/lib/resumableUploads';
import { sendAttachment } from '../../app-agentiz/lib/workerFiles';
import {
  bearerToken,
  mobileTokenExpiresAt,
  mobileTokenNeedsRenewal,
  signMobileToken,
  verifyMobileToken,
} from './mobileAuth';
import { MobileActivityService } from '../services/MobileActivityService';
import { MobileAuthError, MobileAuthService } from '../services/MobileAuthService';
import { MobileCapacityService } from '../services/MobileCapacityService';
import { MobileDeviceService } from '../services/MobileDeviceService';
import { MobileInteractionService } from '../services/MobileInteractionService';
import { MobileNotificationPolicyService } from '../services/MobileNotificationPolicyService';
import { MobileProposalService } from '../services/MobileProposalService';
import { MobileApprovalService } from '../services/MobileApprovalService';
import { MobilePushService } from '../services/MobilePushService';
import { MobileProjectService } from '../services/MobileProjectService';
import { MobileRunService } from '../services/MobileRunService';
import { MobileTaskService } from '../services/MobileTaskService';
import type { AgentRunInteractionAction } from '../../app-agentiz/types/agentiz';

/** Public base path of the mobile API. Versioned so the app can pin a contract. */
export const MOBILE_API_BASE = '/api/agentiz/mobile/v1';

/**
 * Headers carrying a renewed session. Every authenticated answer can bring one, so a client that
 * stores them never has to notice the token is running out; a client that ignores them is not
 * affected, which is why the renewal rides along instead of being an endpoint the app must call.
 */
export const MOBILE_TOKEN_HEADER = 'X-Agentiz-Token';
export const MOBILE_TOKEN_EXPIRES_HEADER = 'X-Agentiz-Token-Expires';

/** The authenticated UserAP instance is attached here by requireAuth for downstream handlers. */
interface AuthedRequest extends Request {
  mobileUser?: Model;
  /** The session this request authenticated with, plus a fresh token when one was minted for it. */
  mobileSession?: { expiresAt: string; renewedToken?: string };
}

function errorResponse(res: Response, error: unknown) {
  // MobileAuthError and the tracker's TaskServiceError both carry the status they want reported.
  // Matching on the shape rather than the class keeps a validation error from app-agentiz (400,
  // "title is required") from being flattened into a 500 the client cannot act on.
  const status = (error as { status?: unknown } | null)?.status;
  if (error instanceof MobileAuthError || (typeof status === 'number' && status >= 400 && status < 600)) {
    return res.status(status as number).json({ message: (error as Error).message });
  }
  return res.status(500).json({ message: error instanceof Error ? error.message : String(error) });
}

/**
 * The mobile API is mounted on the root Express app, not through Adminizer's `adminizerMiddlewares`
 * collection — the same reasoning as the Worker API (see app-agentiz/lib/workerApiRouter.ts). That
 * collection prefixes every route with `/dashboard`, which would bury a machine-facing endpoint
 * behind the admin panel. Mobile clients carry their own JWT and have nothing to do with admin
 * sessions, so they get their own router.
 */
export function createMobileApiRouter(sequelize: Sequelize): Router {
  const router = express.Router();
  // Bearer-token auth, no cookies: a wildcard CORS origin is safe and lets a browser build of the
  // client call the same API a native build does. The renewal headers have to be named explicitly:
  // a browser hides every response header a CORS answer does not list, so without this the web
  // build would be the one client that silently never renews.
  router.use(cors({ exposedHeaders: [MOBILE_TOKEN_HEADER, MOBILE_TOKEN_EXPIRES_HEADER] }));
  router.use(express.json({ limit: '1mb' }));

  router.get(['/healthz', '/readyz'], (_req, res) => {
    res.json({ ok: true });
  });

  // Exchange admin credentials for a bearer token. Everything below requires that token.
  router.post('/auth/login', async (req, res) => {
    try {
      const result = await MobileAuthService.login(
        sequelize,
        String(req.body?.login ?? ''),
        String(req.body?.password ?? ''),
      );
      res.json(result);
    } catch (error) {
      errorResponse(res, error);
    }
  });

  const requireAuth = async (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      const token = bearerToken(req.header('authorization'));
      if (!token) throw new MobileAuthError(401, 'Bearer token is required');
      let payload;
      try {
        payload = verifyMobileToken(token);
      } catch {
        throw new MobileAuthError(401, 'Invalid or expired token');
      }
      req.mobileUser = await MobileAuthService.requireUser(sequelize, payload.sub);
      // Sliding renewal: past half its life the token is replaced on whatever request happened to
      // come in, so a phone that is opened at all keeps a session that never reaches its expiry.
      // The old token stays valid until its own expiry — nothing here is a revocation, and two
      // requests racing must not be able to invalidate each other's credential mid-flight.
      const session: NonNullable<AuthedRequest['mobileSession']> = {
        expiresAt: mobileTokenExpiresAt(payload).toISOString(),
      };
      if (mobileTokenNeedsRenewal(payload)) {
        const renewed = signMobileToken({ sub: payload.sub, login: payload.login });
        session.renewedToken = renewed.token;
        session.expiresAt = renewed.expiresAt.toISOString();
        res.setHeader(MOBILE_TOKEN_HEADER, renewed.token);
      }
      res.setHeader(MOBILE_TOKEN_EXPIRES_HEADER, session.expiresAt);
      req.mobileSession = session;
      next();
    } catch (error) {
      errorResponse(res, error);
    }
  };

  /**
   * Who the token belongs to, and how long it is good for. The app calls this on every launch, so
   * it is also where a renewed token is handed over in the body rather than only in a header — an
   * older build reads neither and simply keeps the token it has, which stays valid.
   */
  router.get('/auth/me', requireAuth, (req: AuthedRequest, res) => {
    res.json({
      user: MobileAuthService.toAuthUser(req.mobileUser),
      expiresAt: req.mobileSession?.expiresAt,
      ...(req.mobileSession?.renewedToken ? { token: req.mobileSession.renewedToken } : {}),
    });
  });

  /**
   * The reader's language, written to their admin profile.
   *
   * A write endpoint on `/auth` rather than a general profile PUT: this is the only field of the
   * profile the app is allowed to change, and every other one of them belongs to the panel, where
   * changing a login or a password is a decision with an audit trail behind it.
   *
   * The updated user comes back in the same shape `/auth/me` answers, so the client can store a
   * session that already agrees with the server instead of guessing what it accepted.
   */
  router.put('/auth/locale', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = await MobileAuthService.setLocale(
        sequelize,
        String(MobileAuthService.toAuthUser(req.mobileUser).id),
        String(req.body?.locale ?? ''),
      );
      res.json({ user: MobileAuthService.toAuthUser(user), expiresAt: req.mobileSession?.expiresAt });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /**
   * Trade a still-valid token for a fresh one, unconditionally. `me` already renews on its own
   * schedule; this exists for a client that wants to ask outright — after a long sleep, or before
   * a background job it does not want to see fail on an expiry it could have avoided.
   */
  router.post('/auth/refresh', requireAuth, (req: AuthedRequest, res) => {
    const user = MobileAuthService.toAuthUser(req.mobileUser);
    const { token, expiresAt } = signMobileToken({ sub: String(user.id), login: user.login });
    res.setHeader(MOBILE_TOKEN_HEADER, token);
    res.setHeader(MOBILE_TOKEN_EXPIRES_HEADER, expiresAt.toISOString());
    res.json({ token, expiresAt: expiresAt.toISOString(), user });
  });

  // Express types a route parameter as `string | string[]` (a `:id*` pattern can repeat), which no
  // service here accepts. One place to collapse it, rather than a cast at every call site.
  const idOf = (req: AuthedRequest, name = 'id') => String((req.params as Record<string, unknown>)[name] ?? '');

  /**
   * Push registration. The app calls this after it signs in and again whenever the OS hands it a
   * new token, so it is an idempotent upsert keyed by the token itself.
   *
   * `pushEnabled` tells the client whether the server can actually deliver anything — without
   * credentials the endpoint still records tokens (so enabling push later needs no app change) and
   * says so, which is the difference between "не настроено" and "не работает" in the app's settings.
   */
  router.post('/devices', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const userId = Number(MobileAuthService.toAuthUser(req.mobileUser).id);
      const device = await MobileDeviceService.register(userId, {
        token: String(req.body?.token ?? ''),
        platform: String(req.body?.platform ?? ''),
        appVersion: req.body?.appVersion === undefined ? null : String(req.body.appVersion),
        deviceName: req.body?.deviceName === undefined ? null : String(req.body.deviceName),
      });
      res.json({
        data: { id: device.id, platform: device.platform },
        pushEnabled: MobilePushService.configured(),
      });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /**
   * Signing out: the phone stops being reachable for this user's questions. The token may be given
   * in the path or in the body — an FCM registration token is opaque and long, and putting it in a
   * URL is only safe as long as it happens to contain nothing that needs escaping.
   */
  router.delete(['/devices', '/devices/:token'], requireAuth, async (req: AuthedRequest, res) => {
    try {
      const userId = Number(MobileAuthService.toAuthUser(req.mobileUser).id);
      await MobileDeviceService.unregister(userId, String(req.params.token ?? req.body?.token ?? ''));
      res.json({ ok: true });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  router.get('/projects', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const ownerId = MobileAuthService.toAuthUser(req.mobileUser).id;
      res.json({ data: await MobileProjectService.listForOwner(ownerId) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  router.get('/projects/:id', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const ownerId = MobileAuthService.toAuthUser(req.mobileUser).id;
      const project = await MobileProjectService.getForOwner(idOf(req), ownerId);
      if (!project) return res.status(404).json({ message: 'Project not found' });
      return res.json({ data: project });
    } catch (error) {
      return errorResponse(res, error);
    }
  });

  /** The signed-in mobile user, recorded as the author of anything they create. */
  const actorOf = (req: AuthedRequest): { id: number | null; name: string } => {
    const user = MobileAuthService.toAuthUser(req.mobileUser) as any;
    const id = Number(user?.id);
    return { id: Number.isFinite(id) ? id : null, name: user?.login ?? 'mobile' };
  };

  const ownerOf = (req: AuthedRequest) => MobileAuthService.toAuthUser(req.mobileUser).id;

  router.get('/projects/:id/tasks', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileTaskService.listForProject(idOf(req), ownerOf(req)) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  router.post('/projects/:id/tasks', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const tags = Array.isArray(req.body?.tags) ? req.body.tags.map(String) : [];
      const data = await MobileTaskService.create(
        idOf(req),
        ownerOf(req),
        {
          title: String(req.body?.title ?? ''),
          description: req.body?.description == null ? null : String(req.body.description),
          tags,
        },
        actorOf(req),
      );
      res.status(201).json({ data });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  router.get('/tasks/:id', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileTaskService.detail(idOf(req), ownerOf(req)) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /**
   * What a launch of this task may choose and what it gets untouched — the app shows the defaults
   * as a line and opens the pickers from it. Separate from the task detail on purpose: the detail
   * is polled every two seconds while a run is live, and this changes only when an operator edits
   * the pipeline or a worker's runners.
   */
  router.get('/tasks/:id/run-options', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileTaskService.runOptions(idOf(req), ownerOf(req)) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  router.post('/tasks/:id/run', requireAuth, async (req: AuthedRequest, res) => {
    try {
      // An empty body is the whole point of the old call and still means "as the pipeline says".
      res.status(202).json({ data: await MobileTaskService.run(idOf(req), ownerOf(req), req.body) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /**
   * What is running right now across every project the caller owns, plus the last finished runs.
   * The per-task history below answers "how did this task go"; this answers "is anything going on",
   * which the app otherwise could not ask without opening every task in turn.
   */
  router.get('/runs', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileRunService.board(ownerOf(req)) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  router.get('/tasks/:id/runs', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileTaskService.runs(idOf(req), ownerOf(req)) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  // `logsAfter` / `logsBefore` page the run log without refetching the rest (the patch alone can be
  // megabytes). Absent, the response is the log's tail, which is what a live run needs.
  router.get('/tasks/:taskId/runs/:runId', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const logQuery = {
        after: typeof req.query.logsAfter === 'string' ? req.query.logsAfter : null,
        before: typeof req.query.logsBefore === 'string' ? req.query.logsBefore : null,
        ...(Number(req.query.logLimit) > 0 ? { limit: Number(req.query.logLimit) } : {}),
      };
      res.json({ data: await MobileTaskService.runDetailForTask(String(req.params.taskId), String(req.params.runId), ownerOf(req), logQuery) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /**
   * Applies a diff the pipeline's `requireApproval` held back — the phone's half of the panel's
   * "Применить" button, and the reason `held_diff` can offer an action instead of a link.
   */
  router.post('/tasks/:taskId/runs/:runId/apply', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileTaskService.applyDiff(
        String(req.params.taskId), String(req.params.runId), ownerOf(req), actorOf(req),
      ) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  router.post('/tasks/:taskId/runs/:runId/cancel', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileTaskService.cancelRun(String(req.params.taskId), String(req.params.runId), ownerOf(req)) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /**
   * Workers and the harness limits they run under. Not scoped to the caller's projects like
   * everything above it: a worker belongs to the installation, and the question this answers —
   * "почему ничего не идёт" — is unanswerable from a project's side. Nothing secret travels here;
   * a subscription holds a name, a policy and percentages, never a credential.
   */
  router.get('/workers', requireAuth, async (_req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileCapacityService.workers() });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  router.get('/workers/:id', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const worker = await MobileCapacityService.worker(idOf(req));
      if (!worker) {
        res.status(404).json({ message: 'Worker not found' });
        return;
      }
      res.json({ data: worker });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /**
   * The same limits seen from the account they belong to. A subscription, not a worker, is what
   * runs out: two workers signed into one account exhaust together, and this is the only view that
   * shows that at all.
   */
  router.get('/subscriptions', requireAuth, async (_req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileCapacityService.subscriptions() });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /**
   * Everything an agent is currently waiting on, across every project the caller owns. A run in
   * `waiting_input` stays parked until one of these is answered, so the app polls this list the way
   * the dashboard's "Вопросы" page does.
   */
  router.get('/interactions', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileInteractionService.listPending(ownerOf(req)) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /**
   * One question, by the id a push notification carried. Separate from the list because a push may
   * be tapped minutes later: by then the question can already be gone from `/interactions`, and the
   * app still has to show *something* rather than an empty list it cannot explain.
   */
  router.get('/interactions/:id', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileInteractionService.getForOwner(idOf(req), ownerOf(req)) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  router.post('/interactions/:id/answer', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const action = String(req.body?.action ?? '') as AgentRunInteractionAction;
      // Only `accept` carries a body; the core service rejects content on decline/cancel, so an
      // empty object must not be smuggled in for them.
      const raw = req.body?.content;
      const content = action === 'accept' && raw && typeof raw === 'object' && !Array.isArray(raw)
        ? raw as Record<string, unknown>
        : null;
      const data = await MobileInteractionService.answer(
        idOf(req),
        ownerOf(req),
        action,
        content,
        actorOf(req),
      );
      res.json({ data });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /**
   * The activity feed — the same journal for every project the caller owns, newest first, paged by
   * an opaque `before` cursor. Written on every event whatever the notification policy says, so
   * "почему не пришёл пуш" is answerable from here.
   */
  router.get('/activities', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileActivityService.list(ownerOf(req), {
        before: typeof req.query.before === 'string' ? req.query.before : null,
        ...(Number(req.query.limit) > 0 ? { limit: Number(req.query.limit) } : {}),
      }) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /** "Ленту видел" — moves the per-user mark the unseen badge is counted against. */
  router.post('/activities/seen', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const at = req.body?.at ? new Date(String(req.body.at)) : undefined;
      const userId = Number(MobileAuthService.toAuthUser(req.mobileUser).id);
      res.json({ data: await MobileActivityService.markSeen(userId, at) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /**
   * Everything actionable right now (questions, reviews, held diffs) plus the unseen counter —
   * one request instead of polling several lists, and the number the app badge shows.
   */
  router.get('/activities/summary', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const userId = Number(MobileAuthService.toAuthUser(req.mobileUser).id);
      res.json({ data: await MobileActivityService.summary(ownerOf(req), userId, {
        // Off by default: a dismissed row is gone from the list, and only the "Скрытые (N)" switch
        // — whose count the summary always reports — asks for them back.
        includeDismissed: req.query.includeDismissed === 'true' || req.query.includeDismissed === '1',
      }) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /**
   * «Прочитал, разбираться не буду» — the exit from a row that holds nothing.
   *
   * A failed run and an opened pull request are reminders: nothing in Agentiz ever closes them, so
   * without this they sit in the inbox until a person stops reading the inbox. Dismissing records
   * *this reader's* decision about *this row* and nothing else — the task keeps its status, the
   * tracker is untouched, the feed keeps its entry, and the same failure happening again is a new
   * run and a new row. Rows that hold a worker's directory or an agent's turn are refused (409):
   * they have real exits, and hiding one hides why the next run will fail.
   *
   * The id is the inbox row's own (`run:<id>`, `pr:<id>`), so it travels in the body rather than in
   * the path — it contains a colon and is a projection's key, not a resource of its own.
   */
  router.post('/activities/inbox/dismiss', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const userId = Number(MobileAuthService.toAuthUser(req.mobileUser).id);
      res.json({ data: await MobileActivityService.dismiss(ownerOf(req), userId, String(req.body?.itemId ?? '')) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /** The undo, so a mis-swipe costs a tap rather than the row. */
  router.post('/activities/inbox/restore', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const userId = Number(MobileAuthService.toAuthUser(req.mobileUser).id);
      res.json({ data: await MobileActivityService.restore(ownerOf(req), userId, String(req.body?.itemId ?? '')) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /** Workspace proposals of the caller's projects; `holding=true` widens to everything holding a directory. */
  router.get('/proposals', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileProposalService.list(ownerOf(req), { holding: req.query.holding === 'true' }) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  router.post('/proposals/:id/approve', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const data = await MobileProposalService.approve(idOf(req), ownerOf(req), {
        revision: Number(req.body?.revision),
        targetBranch: req.body?.targetBranch === undefined ? undefined : String(req.body.targetBranch),
        commitMessage: req.body?.commitMessage === undefined ? undefined : String(req.body.commitMessage),
      }, actorOf(req));
      res.json({ data });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  router.post('/proposals/:id/reject', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const data = await MobileProposalService.reject(idOf(req), ownerOf(req), {
        revision: Number(req.body?.revision),
      }, actorOf(req));
      res.json({ data });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /**
   * The human gate: decisions waiting on this person, and the two buttons that answer them.
   *
   * A foreign or non-decidable request answers **404**, like every other id in this API — the
   * right to decide is the request's own `assigneeToken`, checked per row, so a member who may
   * read the project but not accept work sees nothing here rather than a 403 that confirms the
   * request exists.
   */
  router.get('/approvals', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileApprovalService.list(ownerOf(req)) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  router.get('/approvals/:id', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileApprovalService.byId(idOf(req), ownerOf(req)) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  router.post('/approvals/:id/approve', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const comment = req.body?.comment === undefined ? null : String(req.body.comment);
      // A structured request: the picked option and files uploaded beforehand to the request's
      // task (`POST /tasks/:id/attachments`). Both optional — an older build sends neither.
      const option = req.body?.option ? String(req.body.option) : null;
      const attachmentIds = Array.isArray(req.body?.attachmentIds) ? req.body.attachmentIds.map(String) : null;
      res.json({ data: await MobileApprovalService.decide(idOf(req), ownerOf(req), 'approved', comment, { option, attachmentIds }) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /** The comment is **required** here: it is what the agent receives as its next instruction. */
  router.post('/approvals/:id/reject', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const comment = req.body?.comment === undefined ? '' : String(req.body.comment);
      const attachmentIds = Array.isArray(req.body?.attachmentIds) ? req.body.attachmentIds.map(String) : null;
      res.json({ data: await MobileApprovalService.decide(idOf(req), ownerOf(req), 'rejected', comment, { attachmentIds }) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /** The notification policy, cut down to the caller's projects and their pipelines. */
  router.get('/notification-policy', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileNotificationPolicyService.describe(ownerOf(req)) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /**
   * Replaces `defaults` and the caller's own project/pipeline entries; foreign entries survive
   * untouched. Last-write-wins between simultaneous editors — v1's accepted trade.
   */
  router.put('/notification-policy', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileNotificationPolicyService.update(ownerOf(req), {
        defaults: req.body?.defaults,
        projects: req.body?.projects,
        pipelines: req.body?.pipelines,
      }) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  /**
   * Task attachments — the phone's camera roll reaching the agent.
   *
   * Upload is a **raw body** POST (`application/octet-stream`, name in the query), one file per
   * request, exactly like the panel's: `express.json` above only engages on a JSON content type,
   * so the stream arrives untouched and neither surface needs a multipart parser. One file per
   * request also gives the app per-file progress and a per-file failure for free, which matters
   * on a phone connection far more than it does in a browser.
   */
  router.get('/tasks/:id/attachments', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileTaskService.listAttachments(idOf(req), ownerOf(req)) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  router.post('/tasks/:id/attachments', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const fileName = String(req.query?.fileName ?? '');
      if (!fileName) return res.status(400).json({ message: 'fileName query parameter is required' });
      const contentType = String(req.header('content-type') ?? '').split(';')[0].trim().toLowerCase();
      const content = await readBodyWithLimit(req);
      const data = await MobileTaskService.addAttachment(
        idOf(req),
        ownerOf(req),
        {
          fileName,
          // A generic octet-stream means "the client did not say"; storing it would make every
          // such file un-previewable in the panel for no reason.
          mimeType: contentType && contentType !== 'application/octet-stream' ? contentType : null,
          content,
        },
        actorOf(req),
      );
      return res.status(201).json({ data });
    } catch (error) {
      return errorResponse(res, error);
    }
  });

  /**
   * Resumable uploads — the phone's «Загрузки» (long form: docs/guides/mobile-uploads.md).
   * `POST` opens a session, `GET` says how many bytes the server holds, `PATCH ?offset=N` appends a
   * raw chunk at exactly that offset (409 + the real offset otherwise), the chunk that completes the
   * file answers 201 with the attachment. A client that lost a response asks `GET` and continues.
   */
  router.post('/tasks/:id/uploads', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const fileName = String(req.body?.fileName ?? '');
      if (!fileName) return res.status(400).json({ message: 'fileName is required' });
      const mimeType = String(req.body?.mimeType ?? '').trim().toLowerCase();
      const data = await MobileTaskService.startUpload(idOf(req), ownerOf(req), {
        fileName,
        mimeType: mimeType && mimeType !== 'application/octet-stream' ? mimeType : null,
        size: req.body?.size,
      });
      return res.status(201).json({ data });
    } catch (error) {
      return errorResponse(res, error);
    }
  });

  router.get('/tasks/:id/uploads/:uploadId', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileTaskService.uploadStatus(idOf(req), idOf(req, 'uploadId'), ownerOf(req)) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  router.patch('/tasks/:id/uploads/:uploadId', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const data = await MobileTaskService.appendUploadChunk(
        idOf(req),
        idOf(req, 'uploadId'),
        ownerOf(req),
        Number(req.query?.offset),
        req,
        actorOf(req),
      );
      return res.status(data.attachment ? 201 : 200).json({ data });
    } catch (error) {
      if (error instanceof UploadOffsetError) {
        return res.status(409).json({ message: error.message, data: { offset: error.offset, size: error.size } });
      }
      return errorResponse(res, error);
    }
  });

  router.delete('/tasks/:id/uploads/:uploadId', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileTaskService.cancelUpload(idOf(req), idOf(req, 'uploadId'), ownerOf(req)) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  // The bytes. Streamed rather than buffered — a photo is the one thing this API returns that is
  // measured in megabytes, and the client renders it straight into an image view.
  router.get('/tasks/:id/attachments/:attachmentId', requireAuth, async (req: AuthedRequest, res) => {
    try {
      // A file still on a worker is pulled first (up to ~30 s, then 504 with a message); the answer
      // honours Range, which iOS needs to play a video.
      const attachment = await MobileTaskService.attachmentFile(idOf(req), idOf(req, 'attachmentId'), ownerOf(req));
      await sendAttachment(res, attachment, { disposition: 'inline' });
      return undefined;
    } catch (error) {
      return errorResponse(res, error);
    }
  });

  router.delete('/tasks/:id/attachments/:attachmentId', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.json({ data: await MobileTaskService.removeAttachment(
        idOf(req), idOf(req, 'attachmentId'), ownerOf(req), actorOf(req),
      ) });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  router.post('/tasks/:id/comments', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const data = await MobileTaskService.addComment(
        idOf(req),
        ownerOf(req),
        String(req.body?.body ?? ''),
        actorOf(req),
      );
      res.status(201).json({ data });
    } catch (error) {
      errorResponse(res, error);
    }
  });

  return router;
}
