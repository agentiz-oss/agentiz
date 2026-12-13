import express, { type Express, type RequestHandler } from 'express';

/** Where workers reach the server. Versioned: the path is configured on every worker machine. */
export const WORKER_API_BASE = '/api/agentiz/worker/v1';

/**
 * Ceiling on one worker request. A pipeline result carries the run's **complete** diff (every
 * operation with its content plus the binary patch), which outgrows a megabyte as soon as an agent
 * writes real documents; the server applies its own, stricter limits to what it stores.
 */
export const WORKER_API_MAX_BODY = process.env.AGENTIZ_WORKER_API_MAX_BODY ?? '400mb';

/**
 * Largest patch a run may hand back whole. Above it the patch is truncated and the proposal can no
 * longer be approved, so it has to fit real deliverables: a design with its sources, a prototype with
 * screenshots and a scroll recording. The worker is told this number in `job.limits.maxPatchBytes`
 * (it used to fall back to its own 5 MB). The body limit above is sized for it: one result carries
 * the files (base64), the binary patch and the patch again as base64 — about 3.5× the raw changes.
 */
export const MAX_PATCH_BYTES = Number(process.env.AGENTIZ_MAX_PATCH_BYTES) || 96 * 1024 * 1024;

export function workerApiJsonBody(): RequestHandler {
  return express.json({ limit: WORKER_API_MAX_BODY });
}

/**
 * Must run **before** `appManager.init()`: init puts a global `express.json()` with app-manager's
 * own limit (`BODY_LIMIT`, default 1mb) ahead of every route, so the router's larger limit was
 * never reached — a result over a megabyte answered 413 before it got there. The worker cannot
 * report that 413 either (its failure report carries the same diff), crashes, comes back, claims
 * the same job and runs the agent again, until the lease budget buries it: that is how a
 * successful run on 2026-11-15 ended as "lease expired too many times" with its work in a stash.
 * Whichever parser reads a body first marks it consumed and the rest skip it, which is why
 * reserving the path here is enough. Free of models on purpose — the root `index.ts` imports it
 * before any layer loads.
 */
export function reserveWorkerApiBody(app: Express): void {
  app.use(WORKER_API_BASE, workerApiJsonBody());
}

/** A field of a stored job result above this is replaced by a note: its content lives elsewhere. */
export const JOB_RESULT_FIELD_LIMIT = 1024 * 1024;

const HEAVY_TOP = ['patch', 'patchBase64'];
const HEAVY_OP_FIELDS = ['content', 'contentBase64'];

function omitted(value: string): string {
  return `[omitted: ${Buffer.byteLength(value, 'utf8')} bytes — kept in the run's diff, not repeated on the job]`;
}

/**
 * What `AgentRunJob.result` (a JSONB column) keeps of a worker's result.
 *
 * The full result carries the diff three times — the text patch, the same patch as base64, and every
 * file's content inside `fileOps` — and the run's diff row already stores what is needed from it
 * (`AgentRunDiff.patch` and `.ops`). Nothing reads the job's copy back, but writing it whole is what
 * killed results with big deliverables: Postgres refuses a jsonb value over 268 MB, so a 39 MB video
 * (patch 97 MB + base64 130 MB + files 52 MB) answered HTTP 500 «total size of jsonb object elements
 * exceeds the maximum», the worker retried for minutes, and the work ended in a proposal that could
 * be neither approved nor released (2026-12-11, two proposals).
 *
 * Only fields above `JOB_RESULT_FIELD_LIMIT` are touched, so an ordinary result is stored exactly as
 * before. Pure; exported for tests.
 */
export function compactJobResult(payload: unknown): Record<string, unknown> {
  const source = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = { ...source };
  let compacted = false;
  for (const key of HEAVY_TOP) {
    const value = out[key];
    if (typeof value === 'string' && value.length > JOB_RESULT_FIELD_LIMIT) {
      out[key] = omitted(value);
      compacted = true;
    }
  }
  for (const key of ['fileOps', 'fileChanges']) {
    const ops = out[key];
    if (!Array.isArray(ops)) continue;
    out[key] = ops.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const copy: Record<string, unknown> = { ...(entry as Record<string, unknown>) };
      for (const field of HEAVY_OP_FIELDS) {
        const value = copy[field];
        if (typeof value === 'string' && value.length > JOB_RESULT_FIELD_LIMIT) {
          copy[field] = omitted(value);
          compacted = true;
        }
      }
      return copy;
    });
  }
  if (compacted) out.resultCompacted = true;
  return out;
}
