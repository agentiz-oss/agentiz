import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nodeknit/app-adminizer', () => ({
  AdminizerField: (): PropertyDecorator => (_target: object, _key: string | symbol): void => {},
  AdminizerModel: (): ClassDecorator => (_target: Function): void => {},
  AbstractNotificationService: class {
    protected adminizer: any;
    constructor(adminizer: any) {
      this.adminizer = adminizer;
    }
  },
}));
import fs, { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import express from 'express';
import { Sequelize } from 'sequelize-typescript';
import * as agentizModels from '../models';
import { AgentApprovalRequest } from '../models/AgentApprovalRequest';
import { AgentProject } from '../models/AgentProject';
import { AgentRole } from '../models/AgentRole';
import { AgentRun } from '../models/AgentRun';
import { AgentRunJob } from '../models/AgentRunJob';
import { AgentTask } from '../models/AgentTask';
import { AgentTaskAttachment } from '../models/AgentTaskAttachment';
import { approvalItem } from './inbox';
import { attachmentDiskPath, describeAttachment, storeAttachment } from './taskAttachments';
import {
  claimWorkerFetches,
  ensureAttachmentBytes,
  failWorkerFetch,
  normalizeWorkerPath,
  receiveWorkerFile,
  sweepWorkerFileCache,
} from './workerFiles';
import { createAgentApiRouter } from './agentApi/agentApiRouter';
import { issueRunToken } from './agentApi/runToken';

process.env.AGENTIZ_AGENT_TOKEN_SECRET = 'test-secret';
process.env.AGENTIZ_ATTACHMENTS_DIR = mkdtempSync(join(tmpdir(), 'agentiz-worker-files-'));

const WORKER = 'worker-1';
const ROOT = '/home/agent/projects/openpost';

describe('files pulled from a worker', () => {
  let sequelize: Sequelize;
  let server: Server;
  let base: string;
  let project: AgentProject;
  let run: AgentRun;
  let token: string;

  async function call(method: string, path: string, body?: unknown) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: await response.json() as any };
  }

  /** What the worker's fetch thread does, minus HTTP: take what is waiting, hand over the bytes. */
  async function workerServes(content: (path: string) => string | null) {
    for (const item of await claimWorkerFetches(WORKER)) {
      const bytes = content(String(item.path));
      if (bytes === null) await failWorkerFetch(WORKER, String(item.id), `${item.path}: no such file`);
      else await receiveWorkerFile(WORKER, String(item.id), Readable.from([Buffer.from(bytes)]));
    }
  }

  beforeAll(async () => {
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false, models: Object.values(agentizModels) as any[] });
    const app = express();
    app.use('/agent', createAgentApiRouter());
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/agent`;
  });

  beforeEach(async () => {
    await sequelize.sync({ force: true });
    project = await AgentProject.create({ name: 'Open post', slug: 'openpost', ownerId: 1 } as any);
    await AgentRole.create({ projectId: project.id, key: 'director', title: 'Директор', systemPrompt: 'x' } as any);
    const task = await AgentTask.create({ projectId: project.id, externalId: 'local:plan', title: 'Планёрка', status: 'running', priority: 'normal' } as any);
    run = await AgentRun.create({
      projectId: project.id, taskId: task.id, status: 'running', trigger: 'manual', currentStageIndex: 0,
      pipelineSnapshot: { stages: [{ order: 1, role: 'plan', agentRoleKey: 'director', runtime: { mode: 'host' } }], finalAction: { type: 'none' }, agentApi: true },
    } as any);
    await AgentRunJob.create({
      runId: run.id, projectId: project.id, status: 'running', jobKind: 'pipeline',
      snapshot: { workspace: { workerId: WORKER, path: ROOT, key: null } },
    } as any);
    token = issueRunToken(run.id)!.token;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await sequelize.close();
  });

  it('a request names files; they are listed at once and pulled when opened', async () => {
    const created = await call('POST', '/requests', {
      category: 'Решения совета',
      question: 'Какой вариант главной берём?',
      options: [{ key: 'a', label: 'А', recommended: true }, { key: 'b', label: 'Б' }],
      files: [{ path: 'web/shots/a-1440.png', label: 'Вариант А' }, `${ROOT}/web/shots/scroll.mp4`],
    });
    expect(created.status).toBe(201);
    expect(created.json.files.map((f: any) => [f.fileName, f.mimeType, f.source, f.available]))
      .toEqual([['Вариант А.png', 'image/png', 'worker', false], ['scroll.mp4', 'video/mp4', 'worker', false]]);

    const rows = await AgentTaskAttachment.findAll({ where: { taskId: created.json.taskId }, order: [['createdAt', 'ASC'], ['id', 'ASC']] });
    // Asked for right away, so the first reader does not wait for the round trip.
    expect(rows.map((row) => [row.workerRoot, row.workerPath, row.fetchState]).sort())
      .toEqual([[ROOT, 'web/shots/a-1440.png', 'pending'], [ROOT, 'web/shots/scroll.mp4', 'pending']]);

    // The inbox row carries them, with their task, for the clients to open.
    const approval = (await AgentApprovalRequest.findByPk(created.json.id))!;
    const files = rows.map((row) => ({ ...describeAttachment(row), taskId: row.taskId }));
    const item = approvalItem(approval, { project, task: null, requestFiles: files });
    expect(item.request?.files).toHaveLength(2);
    expect(item.facts).toContain('2 файла');
    // …and a request without files keeps the old shape exactly.
    expect(approvalItem(approval, { project, task: null }).request).not.toHaveProperty('files');

    await workerServes((path) => `bytes of ${path}`);
    const image = rows.find((row) => row.workerPath === 'web/shots/a-1440.png')!;
    const diskPath = await ensureAttachmentBytes(image, { waitMs: 500 });
    expect(fs.readFileSync(diskPath, 'utf8')).toBe('bytes of web/shots/a-1440.png');
    await image.reload();
    expect(image.sizeBytes).toBe('bytes of web/shots/a-1440.png'.length);
    expect(image.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(describeAttachment(image)).toMatchObject({ source: 'worker', available: true });
  });

  it('a reader waits for the worker, then gets the bytes', async () => {
    const created = await call('POST', `/tasks/${run.taskId}/files`, { files: ['report/demo.webm'] });
    expect(created.status).toBe(201);
    const row = (await AgentTaskAttachment.findByPk(created.json.items[0].id))!;
    // The worker answers while the reader is already waiting.
    setTimeout(() => { void workerServes(() => 'video'); }, 150);
    const diskPath = await ensureAttachmentBytes(row, { waitMs: 3000 });
    expect(fs.readFileSync(diskPath, 'utf8')).toBe('video');
  });

  it('a refusal reaches the reader with the worker’s reason; asking again starts over', async () => {
    const created = await call('POST', `/tasks/${run.taskId}/files`, { files: ['missing.png'] });
    const row = (await AgentTaskAttachment.findByPk(created.json.items[0].id))!;
    await workerServes(() => null);
    await row.reload();
    expect(describeAttachment(row)).toMatchObject({ available: false, unavailableReason: 'missing.png: no such file' });

    const waiting = ensureAttachmentBytes(row, { waitMs: 3000 });
    // The failed fetch was put back in the queue for this reader; the file exists by now.
    setTimeout(() => { void workerServes(() => 'found'); }, 150);
    expect(fs.readFileSync(await waiting, 'utf8')).toBe('found');
  });

  it('a silent worker is a 504, and the fetch stays queued', async () => {
    const created = await call('POST', `/tasks/${run.taskId}/files`, { files: ['a.png'] });
    const row = (await AgentTaskAttachment.findByPk(created.json.items[0].id))!;
    await expect(ensureAttachmentBytes(row, { waitMs: 500 })).rejects.toMatchObject({ status: 504 });
    expect(await claimWorkerFetches(WORKER)).toHaveLength(1);
    // Taken once, it is not handed out twice while the lease lasts.
    expect(await claimWorkerFetches(WORKER)).toHaveLength(0);
    expect(await claimWorkerFetches('other-worker')).toHaveLength(0);
  });

  it('the cache expires: bytes go, the row stays, the next reader pulls again', async () => {
    const created = await call('POST', `/tasks/${run.taskId}/files`, { files: ['a.png'] });
    const row = (await AgentTaskAttachment.findByPk(created.json.items[0].id))!;
    await workerServes(() => 'first');
    await row.reload();
    const diskPath = attachmentDiskPath(row);
    expect(fs.existsSync(diskPath)).toBe(true);

    expect(await sweepWorkerFileCache(new Date(Date.now() + 49 * 60 * 60 * 1000))).toBe(1);
    expect(fs.existsSync(diskPath)).toBe(false);
    await row.reload();
    expect(row.cachedUntil).toBeNull();

    setTimeout(() => { void workerServes(() => 'second'); }, 150);
    expect(fs.readFileSync(await ensureAttachmentBytes(row, { waitMs: 3000 }), 'utf8')).toBe('second');
  });

  it('an ordinary upload is untouched: same wire shape, bytes read in place', async () => {
    const upload = await storeAttachment({ taskId: run.taskId, fileName: 'a.txt', mimeType: 'text/plain', content: Buffer.from('x') });
    expect(Object.keys(describeAttachment(upload)).sort())
      .toEqual(['createdAt', 'fileName', 'id', 'mimeType', 'sha256', 'sizeBytes', 'uploadedByName']);
    expect(await ensureAttachmentBytes(upload)).toBe(attachmentDiskPath(upload));
    expect(await sweepWorkerFileCache(new Date(Date.now() + 1e12))).toBe(0);
  });

  it('refuses paths outside the directory and secrets, before writing anything', async () => {
    for (const bad of ['../etc/passwd', '/etc/passwd', '.git/config', 'app/.env', 'x/.ssh/id_rsa', '']) {
      expect(() => normalizeWorkerPath(bad, ROOT)).toThrow();
    }
    expect(normalizeWorkerPath('./web/a.png', ROOT)).toBe('web/a.png');
    expect(normalizeWorkerPath(`${ROOT}/web/a.png`, ROOT)).toBe('web/a.png');

    const refused = await call('POST', '/requests', { category: 'X', question: 'Q?', files: ['ok.png', '../../secret.png'] });
    expect(refused.status).toBe(400);
    expect(await AgentApprovalRequest.count()).toBe(0);
    expect(await AgentTaskAttachment.count()).toBe(0);
  });

  it('a run in a disposable checkout cannot name files', async () => {
    await AgentRunJob.update({ snapshot: {} } as any, { where: { runId: run.id } });
    const refused = await call('POST', '/requests', { category: 'X', question: 'Q?', files: ['a.png'] });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toContain('worker directory');
  });
});
