/**
 * Resumable uploads of task attachments (the phone's «Загрузки»).
 *
 * A 30 MB file over a mobile connection dies halfway more often than not, and the one-shot
 * `POST /tasks/:id/attachments` then starts from zero. Here the file travels in chunks into a
 * **session**; the client asks "how far did you get" (`offset`) and continues from there, in the
 * same app run or after the process was killed and restarted days later.
 *
 * State is on disk, not in the database, on purpose: a session is scratch space with a lifetime
 * (`UPLOAD_TTL_MS`), it needs no queries, and a partial file plus a `meta.json` beside it cannot
 * disagree with each other the way a row and a file can. Layout:
 * `<attachmentsRoot>/_uploads/<uploadId>/{meta.json,data}` — `_uploads` cannot collide with a task
 * directory, those are UUIDs. The bytes are appended strictly at `offset === bytes already on disk`;
 * anything else answers the real offset (409) so the client re-syncs instead of corrupting the file.
 * The last chunk finalizes through `storeAttachmentFile`, i.e. the same row, hash and path rules as
 * every other upload — a resumable file is not a second kind of attachment.
 */
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { Readable } from 'stream';
import type { AgentTaskAttachment } from '../models/AgentTaskAttachment';
import { AttachmentError, attachmentsRoot, sanitizeFileName, storeAttachmentFile } from './taskAttachments';

/** Ceiling of a resumable file. Chunking removes the memory and timeout reasons for 25 MB. */
export const MAX_UPLOAD_BYTES = Math.max(
  1024 * 1024,
  Number(process.env.AGENTIZ_UPLOAD_MAX_BYTES) || 500 * 1024 * 1024,
);
/** Largest single chunk accepted; the client is told a smaller one to use. */
export const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
export const SUGGESTED_CHUNK_BYTES = 1024 * 1024;
/** An abandoned session is swept after this long without a chunk. */
export const UPLOAD_TTL_MS = 7 * 24 * 3600 * 1000;

export interface UploadMeta {
  id: string;
  taskId: string;
  fileName: string;
  mimeType: string | null;
  size: number;
  /** Who started it — the actor id, so a session cannot be continued under another login. */
  ownerKey: string;
  createdAt: number;
  updatedAt: number;
  /** Set once finalized, so a retried last chunk answers the same attachment instead of a 404. */
  attachmentId?: string;
}

export interface UploadState {
  uploadId: string;
  offset: number;
  size: number;
  chunkSize: number;
  attachmentId?: string;
}

export function uploadsRoot(): string {
  return path.join(attachmentsRoot(), '_uploads');
}

function uploadDir(uploadId: string): string {
  // Ids are UUIDs we issued; anything else is a probe, not a session.
  if (!/^[0-9a-f-]{36}$/i.test(uploadId)) throw new AttachmentError(404, 'Upload not found');
  return path.join(uploadsRoot(), uploadId);
}

async function readMeta(uploadId: string): Promise<UploadMeta> {
  try {
    return JSON.parse(await fs.promises.readFile(path.join(uploadDir(uploadId), 'meta.json'), 'utf8')) as UploadMeta;
  } catch (error) {
    if (error instanceof AttachmentError) throw error;
    throw new AttachmentError(404, 'Upload not found');
  }
}

async function writeMeta(meta: UploadMeta): Promise<void> {
  const file = path.join(uploadDir(meta.id), 'meta.json');
  await fs.promises.writeFile(`${file}.tmp`, JSON.stringify(meta));
  await fs.promises.rename(`${file}.tmp`, file);
}

async function bytesOnDisk(uploadId: string): Promise<number> {
  try {
    return (await fs.promises.stat(path.join(uploadDir(uploadId), 'data'))).size;
  } catch {
    return 0;
  }
}

function stateOf(meta: UploadMeta, offset: number): UploadState {
  return {
    uploadId: meta.id,
    offset,
    size: meta.size,
    chunkSize: SUGGESTED_CHUNK_BYTES,
    ...(meta.attachmentId ? { attachmentId: meta.attachmentId } : {}),
  };
}

/** Loads a session and refuses one that belongs to another task or person. */
export async function loadUpload(uploadId: string, ownerKey: string): Promise<UploadMeta> {
  const meta = await readMeta(uploadId);
  // A foreign session reads as missing, never as forbidden: its id must not be confirmable.
  if (meta.ownerKey !== ownerKey) throw new AttachmentError(404, 'Upload not found');
  return meta;
}

export async function startUpload(input: {
  taskId: string;
  fileName: unknown;
  mimeType: string | null;
  size: unknown;
  ownerKey: string;
}): Promise<UploadState> {
  const size = Number(input.size);
  if (!Number.isInteger(size) || size <= 0) throw new AttachmentError(400, 'size must be a positive integer');
  if (size > MAX_UPLOAD_BYTES) {
    throw new AttachmentError(413, `File is larger than the ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)}MB limit`);
  }
  const meta: UploadMeta = {
    id: randomUUID(),
    taskId: input.taskId,
    fileName: sanitizeFileName(input.fileName),
    mimeType: input.mimeType,
    size,
    ownerKey: input.ownerKey,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  await fs.promises.mkdir(uploadDir(meta.id), { recursive: true });
  await writeMeta(meta);
  // Housekeeping rides on the one event that creates the clutter; never delays or fails it.
  void sweepUploads().catch(() => {});
  return stateOf(meta, 0);
}

export async function uploadStatus(uploadId: string, ownerKey: string): Promise<UploadState> {
  const meta = await loadUpload(uploadId, ownerKey);
  return stateOf(meta, meta.attachmentId ? meta.size : await bytesOnDisk(uploadId));
}

/**
 * Appends one chunk at `offset`. A mismatching offset is a 409 carrying the true one: the usual
 * cause is a response lost after the server had already written the chunk, and the right reaction
 * is to continue from what the server has, not to resend and not to start over.
 */
export async function appendChunk(
  uploadId: string,
  ownerKey: string,
  offset: number,
  body: Readable,
): Promise<{ state: UploadState; complete: boolean }> {
  // Two chunks at the same offset (a client retrying while the first request is still alive) would
  // both pass the offset check and both append. Per-session serialization makes the second one see
  // the new size and answer 409 with it.
  const previous = chunkLocks.get(uploadId) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(() => appendChunkLocked(uploadId, ownerKey, offset, body));
  const tail = run.then(() => {}, () => {});
  chunkLocks.set(uploadId, tail);
  void tail.then(() => {
    if (chunkLocks.get(uploadId) === tail) chunkLocks.delete(uploadId);
  });
  return run;
}

const chunkLocks = new Map<string, Promise<void>>();

async function appendChunkLocked(
  uploadId: string,
  ownerKey: string,
  offset: number,
  body: Readable,
): Promise<{ state: UploadState; complete: boolean }> {
  const meta = await loadUpload(uploadId, ownerKey);
  if (meta.attachmentId) return { state: stateOf(meta, meta.size), complete: true };
  const current = await bytesOnDisk(uploadId);
  if (!Number.isInteger(offset) || offset !== current) {
    throw new UploadOffsetError(current, meta.size);
  }
  const room = Math.min(MAX_CHUNK_BYTES, meta.size - current);
  const file = path.join(uploadDir(uploadId), 'data');
  const out = fs.createWriteStream(file, { flags: 'a' });
  let received = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      body.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (received > room) {
          body.unpipe(out);
          out.destroy();
          reject(new AttachmentError(413, 'Chunk exceeds the declared file size or the chunk limit'));
        }
      });
      body.on('error', reject);
      // A dropped connection is the *normal* failure here: keep what arrived. Appending a partial
      // chunk is safe because the next call re-reads the real size from disk.
      body.on('aborted', () => resolve());
      out.on('error', reject);
      out.on('finish', resolve);
      body.pipe(out);
    });
  } catch (error) {
    out.destroy();
    // Whatever landed before a refusal stays only if it is a valid prefix — an oversize chunk is
    // cut back to the offset it started at.
    if (error instanceof AttachmentError) await fs.promises.truncate(file, current).catch(() => {});
    throw error;
  }
  meta.updatedAt = Date.now();
  const offsetNow = await bytesOnDisk(uploadId);
  await writeMeta(meta);
  return { state: stateOf(meta, offsetNow), complete: offsetNow >= meta.size };
}

/** Turns a fully received session into the attachment; idempotent for a retried last chunk. */
export async function finalizeUpload(
  meta: UploadMeta,
  actor: { id: number | null; name: string },
): Promise<AgentTaskAttachment> {
  const dataPath = path.join(uploadDir(meta.id), 'data');
  const size = await bytesOnDisk(meta.id);
  if (size !== meta.size) throw new AttachmentError(409, `Upload incomplete: ${size} of ${meta.size} bytes`);
  const attachment = await storeAttachmentFile({
    taskId: meta.taskId,
    fileName: meta.fileName,
    mimeType: meta.mimeType,
    filePath: dataPath,
    maxBytes: MAX_UPLOAD_BYTES,
    uploadedById: actor.id,
    uploadedByName: actor.name,
  });
  meta.attachmentId = attachment.id;
  meta.updatedAt = Date.now();
  await writeMeta(meta);
  return attachment;
}

export async function cancelUpload(uploadId: string, ownerKey: string): Promise<void> {
  await loadUpload(uploadId, ownerKey);
  await fs.promises.rm(uploadDir(uploadId), { recursive: true, force: true });
}

/** Removes sessions nobody touched for `UPLOAD_TTL_MS`. Safe to call at any time. */
export async function sweepUploads(now = Date.now()): Promise<number> {
  let removed = 0;
  let names: string[] = [];
  try {
    names = await fs.promises.readdir(uploadsRoot());
  } catch {
    return 0;
  }
  for (const name of names) {
    const dir = path.join(uploadsRoot(), name);
    let updatedAt = 0;
    try {
      updatedAt = (JSON.parse(await fs.promises.readFile(path.join(dir, 'meta.json'), 'utf8')) as UploadMeta).updatedAt;
    } catch {
      updatedAt = (await fs.promises.stat(dir).catch((): null => null))?.mtimeMs ?? 0;
    }
    if (now - updatedAt > UPLOAD_TTL_MS) {
      await fs.promises.rm(dir, { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}

/** 409 with the server's real offset — the one error the client must read rather than just report. */
export class UploadOffsetError extends AttachmentError {
  constructor(
    public readonly offset: number,
    public readonly size: number,
  ) {
    super(409, `Offset mismatch: the server has ${offset} bytes`);
  }
}
