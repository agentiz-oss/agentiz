/**
 * Files that live on a worker and are only *named* on the server.
 *
 * An agent working in a directory on a worker (`source: worker_workspace`) produces screenshots,
 * recordings, renders — and asks people about them. Copying all of that to the server up front
 * would store gigabytes nobody opens, so the agent names the files instead (`POST /requests`
 * `files`, `POST /tasks/:id/files` on the Agent API) and each becomes an `AgentTaskAttachment` with
 * `source: 'worker'` on the task: it is listed, counted and shown like any other attachment, but its
 * bytes are pulled from the worker the moment somebody opens it, kept under `storagePath` for
 * `WORKER_FILE_CACHE_MS` and then deleted. The row stays, so the next reader pulls them again.
 *
 * The pull is a tiny queue on the attachment row itself, not a job: a job waits for a free slot
 * behind hours of agent work, while a person is looking at a spinner. The worker polls
 * `POST /file-fetches/claim` from a thread of its own (`worker/src/agentiz_worker/file_fetch.py`),
 * uploads the bytes with `PUT /file-fetches/:id` and reports a refusal with `POST …/fail`.
 * `fetchState`: NULL (nothing asked) → `pending` → `fetching` (taken; re-offered after
 * `FETCH_LEASE_MS`) → `ready` | `failed`. A reader asking again after `failed` starts a new round:
 * the file may exist by now.
 *
 * The path the worker reads is `workerRoot` + `workerPath`. The root is the run's own directory,
 * taken from the job snapshot, never from the agent; the relative path is the agent's and is
 * checked twice — here (no `..`, no `.git`/`.env`/`.ssh`) and on the worker against the real path
 * (a symlink out of the root is refused there).
 *
 * Every read of attachment bytes goes through `ensureAttachmentBytes`, which for an ordinary upload
 * is just `attachmentDiskPath` — so the places that serve files did not have to learn two kinds.
 */
import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { Readable } from 'stream';
import { Op } from 'sequelize';
import { AgentRunJob } from '../models/AgentRunJob';
import type { AgentRun } from '../models/AgentRun';
import { AgentTaskAttachment } from '../models/AgentTaskAttachment';
import {
  AttachmentError,
  MAX_ATTACHMENTS_PER_TASK,
  attachmentDiskPath,
  sanitizeFileName,
} from './taskAttachments';

export const WORKER_FILE_SOURCE = 'worker';

/** How long pulled bytes stay on the server. */
export const WORKER_FILE_CACHE_MS = Math.max(
  60 * 60 * 1000,
  (Number(process.env.AGENTIZ_WORKER_FILE_CACHE_HOURS) || 48) * 60 * 60 * 1000,
);

/** Largest file a worker may hand over — a screen recording, not a dataset. */
export const WORKER_FILE_MAX_BYTES = Math.max(
  1024 * 1024,
  Number(process.env.AGENTIZ_WORKER_FILE_MAX_BYTES) || 1024 * 1024 * 1024,
);

/** A `fetching` row older than this is offered again — the worker that took it died or restarted. */
export const FETCH_LEASE_MS = 3 * 60 * 1000;

/** How long a reader waits for the worker before answering 504 (the pull goes on regardless). */
export const FETCH_WAIT_MS = Number(process.env.AGENTIZ_WORKER_FILE_WAIT_MS) || 30_000;

/** Files one call may name. */
export const MAX_WORKER_FILES_PER_CALL = 30;

const POLL_MS = 400;

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', bmp: 'image/bmp', svg: 'image/svg+xml', heic: 'image/heic',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', oga: 'audio/ogg', wav: 'audio/wav',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', html: 'text/html', htm: 'text/html',
  json: 'application/json', csv: 'text/csv', zip: 'application/zip',
};

export function mimeTypeFor(fileName: string): string | null {
  const ext = /\.([A-Za-z0-9]{1,10})$/.exec(fileName)?.[1]?.toLowerCase();
  return (ext && MIME_BY_EXT[ext]) || null;
}

export function isWorkerFile(attachment: Pick<AgentTaskAttachment, 'source'>): boolean {
  return attachment.source === WORKER_FILE_SOURCE;
}

/** Bytes of a worker file are on the server right now. */
export function isCached(attachment: AgentTaskAttachment): boolean {
  if (!isWorkerFile(attachment)) return true;
  if (!attachment.cachedUntil || attachment.cachedUntil.getTime() <= Date.now()) return false;
  return fs.existsSync(attachmentDiskPath(attachment));
}

/** Segments a worker never serves, whatever the agent asks: repository internals and secrets. */
const FORBIDDEN_SEGMENT = /^(\.git|\.ssh|\.gnupg|\.aws|\.env(\..*)?|\.netrc|\.npmrc|\.pypirc)$/i;

/**
 * The agent's path made relative to the run's directory, or an error naming why not. Absolute
 * paths are accepted when they lie inside the root — an agent tends to print what `pwd` gave it.
 */
export function normalizeWorkerPath(raw: unknown, root: string): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new AttachmentError(400, 'file path is empty');
  let value = raw.trim().replace(/\\/g, '/');
  const posixRoot = root.replace(/\\/g, '/').replace(/\/+$/, '');
  if (value.startsWith('/')) {
    if (value !== posixRoot && !value.startsWith(`${posixRoot}/`)) {
      throw new AttachmentError(400, `${raw}: outside the run's directory ${root}`);
    }
    value = value.slice(posixRoot.length + 1);
  }
  const normalized = path.posix.normalize(value).replace(/^(\.\/)+/, '');
  if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized === '..') {
    throw new AttachmentError(400, `${raw}: outside the run's directory`);
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => FORBIDDEN_SEGMENT.test(segment))) {
    throw new AttachmentError(400, `${raw}: this path is never served from a worker`);
  }
  return normalized;
}

/** The worker directory a run works in, from its job snapshot; null for a disposable checkout. */
export async function runWorkspace(run: Pick<AgentRun, 'id'>): Promise<{ workerId: string; path: string } | null> {
  const job = await AgentRunJob.findOne({
    where: { runId: run.id, jobKind: 'pipeline' },
    order: [['createdAt', 'DESC']],
  });
  const workspace = (job?.snapshot as { workspace?: { workerId?: unknown; path?: unknown } } | undefined)?.workspace;
  if (!workspace || typeof workspace.workerId !== 'string' || typeof workspace.path !== 'string') return null;
  return { workerId: workspace.workerId, path: workspace.path };
}

export interface WorkerFileInput {
  path: string;
  /** What people see instead of the bare file name («Вариант А, 1440»). */
  label?: string;
}

/** `["a.png", {path, label}]` → a checked list, or a 400 naming the bad entry. */
export function parseWorkerFiles(raw: unknown): WorkerFileInput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new AttachmentError(400, 'files must be an array of paths or {path, label}');
  if (raw.length > MAX_WORKER_FILES_PER_CALL) {
    throw new AttachmentError(400, `files: at most ${MAX_WORKER_FILES_PER_CALL} per call`);
  }
  return raw.map((entry, index) => {
    if (typeof entry === 'string') return { path: entry };
    if (entry && typeof entry === 'object' && typeof (entry as { path?: unknown }).path === 'string') {
      const label = (entry as { label?: unknown }).label;
      return { path: (entry as { path: string }).path, label: typeof label === 'string' ? label : undefined };
    }
    throw new AttachmentError(400, `files[${index}]: expected a path or {path, label}`);
  });
}

/** Display name: the label with the file's extension kept, so a viewer still knows it is a video. */
function displayName(input: WorkerFileInput, relative: string): string {
  const base = path.posix.basename(relative);
  const label = input.label?.trim();
  if (!label) return sanitizeFileName(base);
  const ext = path.posix.extname(base);
  return sanitizeFileName(ext && !label.toLowerCase().endsWith(ext.toLowerCase()) ? `${label}${ext}` : label);
}

/**
 * Names files of the run's directory as attachments of `taskId` and asks the worker for them right
 * away, so the first person to open the question does not wait. Validation is all-or-nothing: one
 * bad path refuses the call before any row is written.
 */
export async function attachWorkerFiles(input: {
  taskId: string;
  run: Pick<AgentRun, 'id'>;
  files: WorkerFileInput[];
  uploadedByName?: string | null;
}): Promise<AgentTaskAttachment[]> {
  if (!input.files.length) return [];
  const workspace = await runWorkspace(input.run);
  if (!workspace) {
    throw new AttachmentError(
      400,
      'files: this run has no worker directory (its pipeline works in a disposable checkout) — only a '
        + '`source: worker_workspace` run can name files for the server to pull',
    );
  }
  const relative = input.files.map((file) => normalizeWorkerPath(file.path, workspace.path));
  const existing = await AgentTaskAttachment.count({ where: { taskId: input.taskId } });
  if (existing + relative.length > MAX_ATTACHMENTS_PER_TASK) {
    throw new AttachmentError(400, `Task would have more than ${MAX_ATTACHMENTS_PER_TASK} attachments`);
  }
  const now = new Date();
  const rows: AgentTaskAttachment[] = [];
  for (let index = 0; index < relative.length; index += 1) {
    const id = randomUUID();
    const fileName = displayName(input.files[index], relative[index]);
    const ext = /\.([A-Za-z0-9]{1,10})$/.exec(relative[index])?.[1]?.toLowerCase();
    rows.push(await AgentTaskAttachment.create({
      id,
      taskId: input.taskId,
      fileName,
      mimeType: mimeTypeFor(relative[index]),
      sizeBytes: 0,
      sha256: null,
      storagePath: path.join(input.taskId, `${id}${ext ? `.${ext}` : ''}`),
      uploadedById: null,
      uploadedByName: input.uploadedByName ?? null,
      source: WORKER_FILE_SOURCE,
      workerId: workspace.workerId,
      workerRoot: workspace.path,
      workerPath: relative[index],
      fetchState: 'pending',
      fetchRequestedAt: now,
      fetchError: null,
      cachedUntil: null,
    }));
  }
  return rows;
}

/** Puts a fetch back in the queue unless one is already under way. */
async function requestFetch(attachment: AgentTaskAttachment): Promise<void> {
  const fresh = attachment.fetchRequestedAt && Date.now() - attachment.fetchRequestedAt.getTime() < FETCH_LEASE_MS;
  if ((attachment.fetchState === 'pending' || attachment.fetchState === 'fetching') && fresh) return;
  await attachment.update({ fetchState: 'pending', fetchRequestedAt: new Date(), fetchError: null });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The absolute path of an attachment's bytes on this server, pulling a worker file first when it
 * is not cached. Throws `AttachmentError` 502 when the worker refused (its reason in the message)
 * and 504 when it did not answer within `waitMs` — the pull is not cancelled by that, so asking
 * again a little later usually succeeds.
 */
export async function ensureAttachmentBytes(
  attachment: AgentTaskAttachment,
  options: { waitMs?: number } = {},
): Promise<string> {
  const diskPath = attachmentDiskPath(attachment);
  if (!isWorkerFile(attachment)) return diskPath;
  if (isCached(attachment)) return diskPath;

  await requestFetch(attachment);
  const deadline = Date.now() + (options.waitMs ?? FETCH_WAIT_MS);
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    await attachment.reload();
    if (attachment.fetchState === 'ready' && isCached(attachment)) return diskPath;
    if (attachment.fetchState === 'failed') {
      throw new AttachmentError(502, `Воркер не отдал файл: ${attachment.fetchError || 'без объяснения'}`);
    }
  }
  throw new AttachmentError(
    504,
    'Файл ещё не пришёл с воркера: он не на связи или файл большой. Загрузка продолжается — попробуйте чуть позже.',
  );
}

// ── Worker side ───────────────────────────────────────────────────────────────────────────────

/** Up to `limit` pulls waiting for this worker, marked as taken. */
export async function claimWorkerFetches(workerId: string, limit = 5): Promise<Array<Record<string, unknown>>> {
  const now = new Date();
  const stale = new Date(now.getTime() - FETCH_LEASE_MS);
  const rows = await AgentTaskAttachment.findAll({
    where: {
      source: WORKER_FILE_SOURCE,
      workerId,
      [Op.or]: [
        { fetchState: 'pending' },
        { fetchState: 'fetching', fetchRequestedAt: { [Op.lt]: stale } },
      ],
    },
    order: [['fetchRequestedAt', 'ASC']],
    limit,
  });
  const taken: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    // Conditional on the state we read, so two polls of one worker never take the same file twice.
    const [count] = await AgentTaskAttachment.update(
      { fetchState: 'fetching', fetchRequestedAt: now },
      { where: { id: row.id, fetchState: row.fetchState, fetchRequestedAt: row.fetchRequestedAt } as never },
    );
    if (!count) continue;
    taken.push({ id: row.id, root: row.workerRoot, path: row.workerPath, maxBytes: WORKER_FILE_MAX_BYTES });
  }
  return taken;
}

async function workerRow(workerId: string, id: string): Promise<AgentTaskAttachment> {
  const row = await AgentTaskAttachment.findByPk(id);
  if (!row || !isWorkerFile(row) || row.workerId !== workerId) throw new AttachmentError(404, 'File fetch not found');
  return row;
}

/** The bytes of one pulled file, streamed to disk with the cap held while reading. */
export async function receiveWorkerFile(workerId: string, id: string, body: Readable): Promise<Record<string, unknown>> {
  const row = await workerRow(workerId, id);
  const finalPath = attachmentDiskPath(row);
  await fs.promises.mkdir(path.dirname(finalPath), { recursive: true });
  const tempPath = `${finalPath}.${randomUUID()}.tmp`;
  const hash = createHash('sha256');
  let size = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const out = fs.createWriteStream(tempPath);
      body.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > WORKER_FILE_MAX_BYTES) {
          body.destroy();
          out.destroy();
          reject(new AttachmentError(413, `File is larger than ${Math.floor(WORKER_FILE_MAX_BYTES / 1024 / 1024)}MB`));
          return;
        }
        hash.update(chunk);
      });
      body.on('error', reject);
      out.on('error', reject);
      out.on('finish', () => resolve());
      body.pipe(out);
    });
    await fs.promises.rename(tempPath, finalPath);
  } catch (error) {
    await fs.promises.rm(tempPath, { force: true }).catch(() => {});
    if (error instanceof AttachmentError && error.status === 413) {
      await row.update({ fetchState: 'failed', fetchError: error.message });
    }
    throw error;
  }
  await row.update({
    sizeBytes: size,
    sha256: hash.digest('hex'),
    fetchState: 'ready',
    fetchError: null,
    cachedUntil: new Date(Date.now() + WORKER_FILE_CACHE_MS),
  });
  return { id: row.id, sizeBytes: size, cachedUntil: row.cachedUntil };
}

export async function failWorkerFetch(workerId: string, id: string, error: unknown): Promise<Record<string, unknown>> {
  const row = await workerRow(workerId, id);
  const message = typeof error === 'string' && error.trim() ? error.trim().slice(0, 1000) : 'worker refused';
  await row.update({ fetchState: 'failed', fetchError: message });
  return { id: row.id, fetchState: 'failed' };
}

// ── Cache expiry ──────────────────────────────────────────────────────────────────────────────

/** Deletes pulled bytes past their time; the rows stay and the next reader pulls them again. */
export async function sweepWorkerFileCache(now = new Date()): Promise<number> {
  const rows = await AgentTaskAttachment.findAll({
    where: { source: WORKER_FILE_SOURCE, cachedUntil: { [Op.lt]: now } },
  });
  for (const row of rows) {
    await fs.promises.rm(attachmentDiskPath(row), { force: true }).catch(() => {});
    await row.update({ cachedUntil: null, fetchState: null });
  }
  return rows.length;
}

const TIMER_KEY = Symbol.for('agentiz.workerFileCache.timer');
const SWEEP_MS = 30 * 60 * 1000;

export function startWorkerFileSweeper(): void {
  const holder = globalThis as unknown as Record<symbol, NodeJS.Timeout | undefined>;
  if (holder[TIMER_KEY]) return;
  holder[TIMER_KEY] = setInterval(() => {
    sweepWorkerFileCache().catch((error) => console.error('[agentiz] worker file cache sweep failed', error));
  }, SWEEP_MS);
  holder[TIMER_KEY]!.unref?.();
}

export function stopWorkerFileSweeper(): void {
  const holder = globalThis as unknown as Record<symbol, NodeJS.Timeout | undefined>;
  if (holder[TIMER_KEY]) clearInterval(holder[TIMER_KEY]);
  holder[TIMER_KEY] = undefined;
}

// ── Serving ───────────────────────────────────────────────────────────────────────────────────

/**
 * Answers a request with an attachment's bytes: pulls a worker file first, then `res.sendFile`,
 * which honours `Range` — Safari and iOS refuse to play a video from a server that does not.
 * An `AttachmentError` (worker refused, worker silent) is answered as `{message}` with its status.
 */
export async function sendAttachment(
  res: import('express').Response,
  attachment: AgentTaskAttachment,
  options: {
    disposition: 'inline' | 'attachment';
    contentType?: string | null;
    extraHeaders?: Record<string, string>;
    /** Status for a worker file that could not be pulled, when the caller's protocol needs another. */
    unavailableStatus?: number;
  },
): Promise<void> {
  let diskPath: string;
  try {
    diskPath = await ensureAttachmentBytes(attachment);
  } catch (error) {
    if (error instanceof AttachmentError) {
      const status = options.unavailableStatus && (error.status === 502 || error.status === 504)
        ? options.unavailableStatus
        : error.status;
      res.status(status).json({ message: error.message, error: error.message });
      return;
    }
    throw error;
  }
  if (!fs.existsSync(diskPath)) {
    res.status(404).json({ message: 'Attachment file is missing on disk' });
    return;
  }
  await new Promise<void>((resolve, reject) => {
    res.sendFile(diskPath, {
      headers: {
        'Content-Type': options.contentType || attachment.mimeType || 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `${options.disposition}; filename*=UTF-8''${encodeURIComponent(attachment.fileName)}`,
        ...options.extraHeaders,
      },
      // Bytes behind a session: a shared cache must not keep them, a browser may for a while.
      cacheControl: false,
    }, (error) => {
      if (!error || (error as NodeJS.ErrnoException).code === 'ECONNABORTED') resolve();
      else reject(error);
    });
  });
}

/**
 * A worker file named on another task as well (a batch's umbrella task gathering its sources):
 * a second row pointing at the same file on the same worker, not a copy of the bytes — the point of
 * leaving them on the worker is not to keep gigabytes nobody asked for.
 */
export async function cloneWorkerFile(attachment: AgentTaskAttachment, taskId: string): Promise<AgentTaskAttachment> {
  const id = randomUUID();
  const ext = path.extname(attachment.storagePath);
  return AgentTaskAttachment.create({
    id,
    taskId,
    fileName: attachment.fileName,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
    sha256: attachment.sha256,
    storagePath: path.join(taskId, `${id}${ext}`),
    uploadedById: attachment.uploadedById,
    uploadedByName: attachment.uploadedByName,
    source: WORKER_FILE_SOURCE,
    workerId: attachment.workerId,
    workerRoot: attachment.workerRoot,
    workerPath: attachment.workerPath,
    fetchState: null,
    fetchRequestedAt: null,
    fetchError: null,
    cachedUntil: null,
  });
}
