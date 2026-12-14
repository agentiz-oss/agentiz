import { Op } from 'sequelize';
import { AgentTask } from '../models/AgentTask';
import { AgentTaskAttachment } from '../models/AgentTaskAttachment';
import { dispatchPrefetch, type PrefetchEvent } from './activityNotifiers';
import { recipientsForProject } from './access/projectAccess';
import { isCached, isWorkerFile } from './workerFiles';

/**
 * Tells phones that a task's files are ready to be fetched ahead of time (guide:
 * `docs/guides/mobile-prefetch.md`).
 *
 * Fed from `AgentTaskAttachment`'s `@AfterCreate` — the one place every writer of an attachment
 * passes (panel upload, phone upload, resumable session, an agent naming worker files, Telegram) —
 * and **debounced per task**, because a task arrives with its files one row at a time and a phone
 * should get one hint for the batch, not one per file.
 *
 * A worker file is a row before it is bytes: the hint waits (bounded) until the pull from the worker
 * is `ready`, because a phone told about bytes that are not on the server yet would either wait 30 s
 * on the download endpoint or get a 504. A file that does not arrive in time is simply left out: the
 * phone fetches it on open as it always did. Nothing here is an activity — no feed row, no policy.
 */

const DEBOUNCE_MS = Number(process.env.AGENTIZ_PREFETCH_DEBOUNCE_MS) || 5_000;
const WORKER_WAIT_MS = Number(process.env.AGENTIZ_PREFETCH_WORKER_WAIT_MS) || 2 * 60_000;
const POLL_MS = 2_000;
export const PREFETCH_FILE_MAX_BYTES = Number(process.env.AGENTIZ_PREFETCH_FILE_MAX_BYTES) || 50 * 1024 * 1024;
export const PREFETCH_BATCH_MAX_BYTES = Number(process.env.AGENTIZ_PREFETCH_BATCH_MAX_BYTES) || 200 * 1024 * 1024;
export const PREFETCH_MAX_FILES = 20;

interface Pending {
  timer: NodeJS.Timeout;
  attachmentIds: Set<string>;
  uploaderIds: Set<number | null>;
}

// Same tsx double-instantiation hazard as every registry here.
const KEY = Symbol.for('agentiz.attachmentPrefetch.pending');
function pending(): Map<string, Pending> {
  const holder = globalThis as unknown as Record<symbol, Map<string, Pending>>;
  if (!holder[KEY]) holder[KEY] = new Map();
  return holder[KEY];
}

/** Called by the model hook. Never throws and never waits. */
export function scheduleAttachmentPrefetch(attachment: Pick<AgentTaskAttachment, 'id' | 'taskId' | 'uploadedById'>): void {
  const map = pending();
  const held = map.get(attachment.taskId);
  if (held) {
    clearTimeout(held.timer);
    held.attachmentIds.add(attachment.id);
    held.uploaderIds.add(attachment.uploadedById ?? null);
    held.timer = setTimeout(() => void flush(attachment.taskId), DEBOUNCE_MS);
    return;
  }
  const entry: Pending = {
    attachmentIds: new Set([attachment.id]),
    uploaderIds: new Set([attachment.uploadedById ?? null]),
    timer: setTimeout(() => void flush(attachment.taskId), DEBOUNCE_MS),
  };
  entry.timer.unref?.();
  map.set(attachment.taskId, entry);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rows that are fetchable now, waiting for worker pulls up to `WORKER_WAIT_MS`. */
async function readyRows(ids: string[]): Promise<AgentTaskAttachment[]> {
  const deadline = Date.now() + WORKER_WAIT_MS;
  for (;;) {
    const rows = await AgentTaskAttachment.findAll({ where: { id: { [Op.in]: ids } } });
    const waiting = rows.some((row) => isWorkerFile(row) && row.fetchState !== 'failed' && !isCached(row));
    if (!waiting || Date.now() >= deadline) return rows.filter((row) => !isWorkerFile(row) || isCached(row));
    await sleep(POLL_MS);
  }
}

/** What goes in a hint: files within the limits, smallest first so a big one cannot starve the rest. */
export function pickPrefetchFiles(rows: AgentTaskAttachment[]): PrefetchEvent['files'] {
  const files: PrefetchEvent['files'] = [];
  let total = 0;
  for (const row of [...rows].sort((a, b) => a.sizeBytes - b.sizeBytes)) {
    if (files.length >= PREFETCH_MAX_FILES) break;
    if (row.sizeBytes <= 0 || row.sizeBytes > PREFETCH_FILE_MAX_BYTES) continue;
    if (total + row.sizeBytes > PREFETCH_BATCH_MAX_BYTES) continue;
    total += row.sizeBytes;
    files.push({
      attachmentId: row.id,
      fileName: row.fileName,
      mimeType: row.mimeType,
      sizeBytes: row.sizeBytes,
      sha256: row.sha256,
    });
  }
  return files;
}

async function flush(taskId: string): Promise<void> {
  const held = pending().get(taskId);
  if (!held) return;
  pending().delete(taskId);
  try {
    const task = await AgentTask.findByPk(taskId, { attributes: ['id', 'projectId'] });
    if (!task) return;
    const files = pickPrefetchFiles(await readyRows([...held.attachmentIds]));
    if (files.length === 0) return;
    // Whoever uploaded from their own phone already has the bytes; several uploaders (or none known)
    // means everybody is told.
    const only = held.uploaderIds.size === 1 ? [...held.uploaderIds][0] : null;
    const recipientIds = (await recipientsForProject(task.projectId)).filter((id) => only === null || id !== only);
    if (recipientIds.length === 0) return;
    dispatchPrefetch({ taskId, projectId: task.projectId, recipientIds, files });
  } catch (error) {
    console.warn(`[app-agentiz] attachment prefetch for task ${taskId} failed:`, error instanceof Error ? error.message : error);
  }
}

/** For tests: run a task's pending hint now. */
export async function flushAttachmentPrefetchNow(taskId: string): Promise<void> {
  const held = pending().get(taskId);
  if (held) clearTimeout(held.timer);
  await flush(taskId);
}
