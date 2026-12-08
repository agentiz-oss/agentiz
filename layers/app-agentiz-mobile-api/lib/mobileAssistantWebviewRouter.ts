import { randomBytes } from 'crypto';
import express, { type Request, type Response, type Router } from 'express';
import jwt from 'jsonwebtoken';
import type { Model, Sequelize } from 'sequelize';
import { bearerToken, verifyMobileToken } from './mobileAuth';
import { MobileAuthError, MobileAuthService } from '../services/MobileAuthService';

/** The model registered by app-agentiz and rendered by the shared Adminizer UI. */
const ASSISTANT_MODEL_ID = 'agentiz-assistant';
const LAUNCH_TTL_MS = 60_000;
/** What the native chat is called until the panel's own `status` answers with the model's title. */
const ASSISTANT_TITLE = 'Agentiz Assistant';
/**
 * The session a native client holds in memory and puts into a Cookie header itself. Short because
 * nothing revokes it: the client asks again before it runs out (and on a 401 from the agent routes),
 * and every such request passes the mobile token and the permission check again.
 */
const NATIVE_SESSION_TTL_SECONDS = 60 * 60;
/** The WebView's cookie, the lifetime Adminizer's own login gives. */
const WEBVIEW_SESSION_TTL_SECONDS = 60 * 60 * 24 * 15;

type AdminizerRuntime = {
  jwtSecret: string;
  accessRightsHelper: {
    // The asynchronous decision, and the only one that can honour a contextual token's `check`:
    // adminizer 5.1.0-build.25 froze the deprecated `hasPermission` at a synchronous, fail-closed
    // boolean precisely so a missing `await` could not silently grant access.
    checkPermission(token: string, user: any): Promise<boolean>;
  };
};

type Launch = { userId: string; expiresAt: number };

/**
 * A process-global registry is intentional: tsx can load a layer through both ESM and CJS graphs.
 * Launch codes are one-use bootstrap credentials, not durable sessions, so in-memory storage is
 * sufficient for the current single-process deployment.
 */
const launchStoreSymbol = Symbol.for('agentiz.mobileAssistantLaunches');
function launches(): Map<string, Launch> {
  const globalStore = globalThis as typeof globalThis & { [launchStoreSymbol]?: Map<string, Launch> };
  return (globalStore[launchStoreSymbol] ??= new Map<string, Launch>());
}

function mobileError(res: Response, error: unknown) {
  const status = (error as { status?: unknown } | null)?.status;
  if (error instanceof MobileAuthError || (typeof status === 'number' && status >= 400 && status < 600)) {
    return res.status(status as number).json({ message: (error as Error).message });
  }
  return res.status(500).json({ message: error instanceof Error ? error.message : String(error) });
}

async function hasAssistantAccess(adminizer: AdminizerRuntime, user: Model): Promise<boolean> {
  return await adminizer.accessRightsHelper.checkPermission(`ai-assistant-${ASSISTANT_MODEL_ID}`, user);
}

async function mobileUserFromBearer(req: Request, sequelize: Sequelize): Promise<Model> {
  const token = bearerToken(req.header('authorization'));
  if (!token) throw new MobileAuthError(401, 'Bearer token is required');
  try {
    return await MobileAuthService.requireUser(sequelize, verifyMobileToken(token).sub);
  } catch (error) {
    if (error instanceof MobileAuthError) throw error;
    throw new MobileAuthError(401, 'Invalid or expired token');
  }
}

/**
 * The value of the `adminizer_jwt` cookie: deliberately the same payload Adminizer's own login
 * controller signs (`id`, `login`, `isAdministrator` — `verifyUser` in adminizer 5.1.0-build.29
 * requires the first two), so the later AI API requests go through Adminizer's normal `req.user`
 * and permission logic. Only the lifetime differs between the two callers.
 */
function signAdminizerSession(user: any, adminizer: AdminizerRuntime, ttlSeconds: number): string {
  return jwt.sign({
    id: user.get('id'),
    login: user.get('login'),
    isAdministrator: Boolean(user.get('isAdministrator')),
  }, adminizer.jwtSecret, { algorithm: 'HS256', expiresIn: ttlSeconds });
}

function issueAdminizerCookie(res: Response, user: any, adminizer: AdminizerRuntime) {
  const token = signAdminizerSession(user, adminizer, WEBVIEW_SESSION_TTL_SECONDS);
  // The assistant is embedded in an iframe/WebView owned by the mobile application, so on the
  // public HTTPS deployment this is a cross-site navigation. Lax cookies are not sent for the
  // redirected iframe request and Adminizer consequently sees no req.user. CHIPS keeps this
  // cookie isolated per embedding top-level site while allowing it through that iframe.
  const embedded = process.env.NODE_ENV === 'production';
  res.cookie('adminizer_jwt', token, {
    httpOnly: true,
    sameSite: embedded ? 'none' : 'lax',
    secure: embedded,
    partitioned: embedded,
    path: '/',
    maxAge: WEBVIEW_SESSION_TTL_SECONDS * 1000,
  });
}

/**
 * WebView login bridge for the exact Adminizer agent UI. The standalone Inertia page is contributed
 * by this layer through `adminizerMiddlewares`; after redirect only Adminizer's HttpOnly cookie remains.
 */
export function createMobileAssistantWebviewRouter(sequelize: Sequelize, adminizer: AdminizerRuntime, routePrefix = '/dashboard'): Router {
  const router = express.Router();

  router.post('/webview-session', async (req, res) => {
    try {
      const user = await mobileUserFromBearer(req, sequelize);
      if (!(await hasAssistantAccess(adminizer, user))) throw new MobileAuthError(403, 'You do not have access to the Agentiz Assistant');

      const store = launches();
      const now = Date.now();
      for (const [code, launch] of store) if (launch.expiresAt <= now) store.delete(code);
      const code = randomBytes(32).toString('base64url');
      store.set(code, { userId: String((user as any).get('id')), expiresAt: now + LAUNCH_TTL_MS });
      res.json({ url: `${req.baseUrl}/webview?code=${encodeURIComponent(code)}`, expiresAt: new Date(now + LAUNCH_TTL_MS).toISOString() });
    } catch (error) {
      mobileError(res, error);
    }
  });

  /**
   * The native chat: the client draws the conversation itself and speaks Adminizer's agent routes
   * directly, so instead of a page to open it gets where those routes are and the cookie that opens
   * them. The CSRF names are what adminizer's Inertia adapter compares (`XSRF-TOKEN` cookie against
   * the `x-xsrf-token` header, a double submit the client fills with a value of its own); build.29
   * exempts `/api/` routes from that check, and the pair is named anyway so that changing does not
   * need an app release. `/webview-session` and `/webview` stay for the builds already shipped.
   */
  router.post('/session', async (req, res) => {
    try {
      const user = await mobileUserFromBearer(req, sequelize);
      if (!(await hasAssistantAccess(adminizer, user))) throw new MobileAuthError(403, 'You do not have access to the Agentiz Assistant');
      const now = Date.now();
      res.json({
        transport: 'adminizer-agent',
        model: ASSISTANT_MODEL_ID,
        title: ASSISTANT_TITLE,
        base: `${routePrefix.replace(/\/+$/, '')}/api/ai-assistant/agent/${encodeURIComponent(ASSISTANT_MODEL_ID)}`,
        cookie: { name: 'adminizer_jwt', value: signAdminizerSession(user, adminizer, NATIVE_SESSION_TTL_SECONDS) },
        csrf: { cookie: 'XSRF-TOKEN', header: 'X-XSRF-TOKEN' },
        expiresAt: new Date(now + NATIVE_SESSION_TTL_SECONDS * 1000).toISOString(),
      });
    } catch (error) {
      mobileError(res, error);
    }
  });

  router.get('/webview', async (req, res) => {
    try {
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const launch = launches().get(code);
      // Delete before any async operation: a double navigation cannot redeem a launch twice.
      if (code) launches().delete(code);
      if (!launch || launch.expiresAt <= Date.now()) throw new MobileAuthError(401, 'WebView launch link is invalid or expired');
      const user = await MobileAuthService.requireUser(sequelize, launch.userId);
      if (!(await hasAssistantAccess(adminizer, user))) throw new MobileAuthError(403, 'You do not have access to the Agentiz Assistant');
      issueAdminizerCookie(res, user, adminizer);
      res.redirect(303, `${routePrefix}/mobile-assistant`);
    } catch (error) {
      mobileError(res, error);
    }
  });

  return router;
}
