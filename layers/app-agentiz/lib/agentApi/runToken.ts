import { createHash, createHmac, timingSafeEqual } from 'crypto';

/**
 * Run tokens: the credential an agent gets for the Agent API while its run is alive.
 *
 * Stateless on purpose — `agr1.<runId>.<expiresAtSec>.<signature>` — so no table and no migration:
 * the signature proves the server issued it for that run, and the Agent API router additionally
 * refuses it once the run is no longer active (see `agentApiRouter.ts`). Expiry only bounds a token
 * that leaked from a run which somehow never finished.
 *
 * The secret is `AGENTIZ_AGENT_TOKEN_SECRET`, or derived from `MCP_ADMIN_KEY` / `AP_PASSWORD_SALT`
 * so an existing deployment works without a new variable. With none of them set the feature is off:
 * `issueRunToken` returns null and the worker gets no token.
 */

const PREFIX = 'agr1';
export const RUN_TOKEN_TTL_SEC = 24 * 60 * 60;

function secret(): Buffer | null {
  const explicit = process.env.AGENTIZ_AGENT_TOKEN_SECRET?.trim();
  if (explicit) return Buffer.from(explicit, 'utf8');
  const base = process.env.MCP_ADMIN_KEY?.trim() || process.env.AP_PASSWORD_SALT?.trim();
  if (!base) return null;
  // Derived, never the admin key itself: a run token's signature must not double as a way to test
  // guesses of MCP_ADMIN_KEY.
  return createHash('sha256').update(`agentiz-agent-run-token:${base}`).digest();
}

function sign(key: Buffer, body: string): string {
  return createHmac('sha256', key).update(body).digest('base64url');
}

export function runTokensEnabled(): boolean {
  return secret() !== null;
}

export function issueRunToken(runId: string, nowMs = Date.now()): { token: string; expiresAt: Date } | null {
  const key = secret();
  if (!key) return null;
  const expiresAtSec = Math.floor(nowMs / 1000) + RUN_TOKEN_TTL_SEC;
  const body = `${PREFIX}.${runId}.${expiresAtSec}`;
  return { token: `${body}.${sign(key, body)}`, expiresAt: new Date(expiresAtSec * 1000) };
}

/** The run id the token was issued for, or null for anything forged, malformed or expired. */
export function verifyRunToken(token: string, nowMs = Date.now()): string | null {
  const key = secret();
  if (!key || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== PREFIX) return null;
  const [, runId, expRaw, signature] = parts;
  const expiresAtSec = Number(expRaw);
  if (!runId || !Number.isInteger(expiresAtSec)) return null;
  const expected = Buffer.from(sign(key, `${PREFIX}.${runId}.${expRaw}`));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  if (expiresAtSec * 1000 <= nowMs) return null;
  return runId;
}
