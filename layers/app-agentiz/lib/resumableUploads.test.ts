import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nodeknit/app-adminizer', () => ({
  AdminizerField: (): PropertyDecorator => (_target: object, _key: string | symbol): void => {},
  AdminizerModel: (): ClassDecorator => (_target: Function): void => {},
}));
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { Sequelize } from 'sequelize-typescript';
import * as agentizModels from '../models';
import { AgentProject } from '../models/AgentProject';
import { AgentTask } from '../models/AgentTask';
import {
  UPLOAD_TTL_MS,
  UploadOffsetError,
  appendChunk,
  cancelUpload,
  finalizeUpload,
  loadUpload,
  startUpload,
  sweepUploads,
  uploadStatus,
} from './resumableUploads';
import { attachmentDiskPath } from './taskAttachments';

describe('resumable uploads', () => {
  let sequelize: Sequelize;
  let root: string;
  let taskId = '';
  const actor = { id: 1, name: 'tester' };
  const file = Buffer.from(Array.from({ length: 3000 }, (_, i) => i % 251));

  beforeAll(async () => {
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false, models: Object.values(agentizModels) as any[] });
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentiz-uploads-'));
    process.env.AGENTIZ_ATTACHMENTS_DIR = root;
  });
  afterAll(async () => {
    delete process.env.AGENTIZ_ATTACHMENTS_DIR;
    fs.rmSync(root, { recursive: true, force: true });
    await sequelize.close();
  });
  beforeEach(async () => {
    await sequelize.sync({ force: true });
    const project = await AgentProject.create({ name: 'P', slug: 'p', ownerId: 1 } as any);
    taskId = (await AgentTask.create({
      projectId: project.id, externalId: 'local:1', title: 'T', status: 'new', priority: 'normal',
    } as any)).id;
  });

  const open = () => startUpload({ taskId, fileName: '../big.bin', mimeType: null, size: file.length, ownerKey: 'u1' });
  const send = (id: string, offset: number, end: number, owner = 'u1') =>
    appendChunk(id, owner, offset, Readable.from([file.subarray(offset, end)]));

  it('assembles a file sent in chunks, surviving a "restart" in the middle', async () => {
    const { uploadId } = await open();
    expect((await send(uploadId, 0, 1000)).complete).toBe(false);
    // The client process dies here; a new one only knows the id and asks where to continue.
    const { offset } = await uploadStatus(uploadId, 'u1');
    expect(offset).toBe(1000);
    await send(uploadId, offset, 2000);
    const last = await send(uploadId, 2000, 3000);
    expect(last.complete).toBe(true);
    const attachment = await finalizeUpload(await loadUpload(uploadId, 'u1'), actor);
    expect(attachment.fileName).toBe('big.bin');
    expect(attachment.sizeBytes).toBe(3000);
    expect(fs.readFileSync(attachmentDiskPath(attachment)).equals(file)).toBe(true);
  });

  it('answers the real offset when the client is out of step, and keeps the file intact', async () => {
    const { uploadId } = await open();
    await send(uploadId, 0, 1000);
    await expect(send(uploadId, 500, 1500)).rejects.toMatchObject({ status: 409, offset: 1000 });
    await expect(send(uploadId, 500, 1500)).rejects.toBeInstanceOf(UploadOffsetError);
    expect((await uploadStatus(uploadId, 'u1')).offset).toBe(1000);
  });

  it('serializes two chunks sent at the same offset', async () => {
    const { uploadId } = await open();
    const results = await Promise.allSettled([send(uploadId, 0, 1000), send(uploadId, 0, 1000)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await uploadStatus(uploadId, 'u1')).offset).toBe(1000);
  });

  it('refuses a chunk past the declared size and cuts it back', async () => {
    const { uploadId } = await open();
    await send(uploadId, 0, 1000);
    await expect(
      appendChunk(uploadId, 'u1', 1000, Readable.from([Buffer.alloc(5000)])),
    ).rejects.toMatchObject({ status: 413 });
    expect((await uploadStatus(uploadId, 'u1')).offset).toBe(1000);
  });

  it('hides a session from another person and from a malformed id', async () => {
    const { uploadId } = await open();
    await expect(uploadStatus(uploadId, 'u2')).rejects.toMatchObject({ status: 404 });
    await expect(uploadStatus('../../etc', 'u1')).rejects.toMatchObject({ status: 404 });
  });

  it('rejects an empty or oversize declaration', async () => {
    await expect(startUpload({ taskId, fileName: 'a', mimeType: null, size: 0, ownerKey: 'u1' })).rejects.toMatchObject({ status: 400 });
    await expect(startUpload({ taskId, fileName: 'a', mimeType: null, size: 1e12, ownerKey: 'u1' })).rejects.toMatchObject({ status: 413 });
  });

  it('cancels and sweeps abandoned sessions', async () => {
    const a = await open();
    const b = await open();
    await cancelUpload(a.uploadId, 'u1');
    await expect(uploadStatus(a.uploadId, 'u1')).rejects.toMatchObject({ status: 404 });
    expect(await sweepUploads(Date.now() + UPLOAD_TTL_MS + 1000)).toBeGreaterThanOrEqual(1);
    await expect(uploadStatus(b.uploadId, 'u1')).rejects.toMatchObject({ status: 404 });
  });
});
