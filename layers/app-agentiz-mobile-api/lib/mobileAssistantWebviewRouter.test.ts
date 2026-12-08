import type { AddressInfo } from 'net';
import type { Server } from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMobileAssistantWebviewRouter } from './mobileAssistantWebviewRouter';
import { signMobileToken } from './mobileAuth';
import { MobileAuthError, MobileAuthService } from '../services/MobileAuthService';

const ADMINIZER_SECRET = 'adminizer-secret';
const HOUR = 60 * 60;

function fakeUser(attrs: Record<string, unknown>) {
  return { get: (key: string) => attrs[key] } as any;
}

/**
 * The native chat's session: the mobile token turned into what Adminizer's own agent routes accept.
 * The JWT is checked the way adminizer's `verifyUser` reads it (its secret, `id` and `login` in the
 * payload), because a session those routes refuse fails far from here — as a 401 inside the chat.
 */
describe('POST /assistant/session', () => {
  const originalSecret = process.env.AGENTIZ_MOBILE_JWT_SECRET;
  let server: Server;
  let base: string;
  let allowed: boolean;
  const checkPermission = vi.fn(async () => allowed);

  beforeEach(async () => {
    process.env.AGENTIZ_MOBILE_JWT_SECRET = 'test-secret';
    allowed = true;
    checkPermission.mockClear();
    vi.spyOn(MobileAuthService, 'requireUser').mockImplementation(async (_sequelize, id) => {
      if (String(id) !== '7') throw new MobileAuthError(401, 'User no longer exists');
      return fakeUser({ id: 7, login: 'ivan', isAdministrator: false });
    });
    const app = express();
    app.use(
      '/api/agentiz/mobile/v1/assistant',
      createMobileAssistantWebviewRouter({} as any, { jwtSecret: ADMINIZER_SECRET, accessRightsHelper: { checkPermission } }, '/dashboard/'),
    );
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/agentiz/mobile/v1/assistant`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise((resolve) => server.close(resolve));
    if (originalSecret === undefined) delete process.env.AGENTIZ_MOBILE_JWT_SECRET;
    else process.env.AGENTIZ_MOBILE_JWT_SECRET = originalSecret;
  });

  const post = (path: string, token?: string) =>
    fetch(`${base}${path}`, { method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {} });

  it('answers where the agent routes are and a one-hour cookie Adminizer will accept', async () => {
    const before = Date.now();
    const res = await post('/session', signMobileToken({ sub: '7', login: 'ivan' }).token);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body).toMatchObject({
      transport: 'adminizer-agent',
      model: 'agentiz-assistant',
      base: '/dashboard/api/ai-assistant/agent/agentiz-assistant',
      cookie: { name: 'adminizer_jwt' },
      csrf: { cookie: 'XSRF-TOKEN', header: 'X-XSRF-TOKEN' },
    });
    expect(typeof body.title).toBe('string');
    expect(checkPermission).toHaveBeenCalledWith('ai-assistant-agentiz-assistant', expect.anything());

    const payload = jwt.verify(body.cookie.value, ADMINIZER_SECRET, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    expect(payload).toMatchObject({ id: 7, login: 'ivan', isAdministrator: false });
    expect(payload.exp! - payload.iat!).toBe(HOUR);

    const expiresAt = Date.parse(body.expiresAt);
    expect(expiresAt).toBeGreaterThanOrEqual(before + HOUR * 1000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + HOUR * 1000);
    // Held by the client, never set on the response: a Set-Cookie here would hand a browser build
    // a panel session nobody asked for.
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('refuses a request without a mobile token, and a token of nobody', async () => {
    expect((await post('/session')).status).toBe(401);
    expect((await post('/session', 'not-a-token')).status).toBe(401);
    expect((await post('/session', signMobileToken({ sub: '8', login: 'gone' }).token)).status).toBe(401);
    expect(checkPermission).not.toHaveBeenCalled();
  });

  it('answers 403 to an account without the assistant, with no session in the body', async () => {
    allowed = false;
    const res = await post('/session', signMobileToken({ sub: '7', login: 'ivan' }).token);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ message: 'You do not have access to the Agentiz Assistant' });
  });

  it('keeps the launch link of the WebView builds already shipped', async () => {
    const res = await post('/webview-session', signMobileToken({ sub: '7', login: 'ivan' }).token);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.url).toMatch(/^\/api\/agentiz\/mobile\/v1\/assistant\/webview\?code=/);

    const redeemed = await fetch(`${base}/webview?code=${new URL(body.url, base).searchParams.get('code')}`, { redirect: 'manual' });
    expect(redeemed.status).toBe(303);
    const cookie = redeemed.headers.get('set-cookie') ?? '';
    const value = /adminizer_jwt=([^;]+)/.exec(cookie)?.[1] ?? '';
    const payload = jwt.verify(decodeURIComponent(value), ADMINIZER_SECRET) as jwt.JwtPayload;
    expect(payload.exp! - payload.iat!).toBe(15 * 24 * HOUR);
  });
});
