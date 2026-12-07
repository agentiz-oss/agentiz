import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nodeknit/app-adminizer', () => ({
  AdminizerField: (): PropertyDecorator => (_target: object, _key: string | symbol): void => {},
  AdminizerModel: (): ClassDecorator => (_target: Function): void => {},
  AbstractNotificationService: class {},
}));
import { Sequelize } from 'sequelize-typescript';
import type { NodeContext, WorkflowMsg } from '@nodeknit/app-workflow';
import * as agentizModels from '../../models';
import { AgentProject } from '../../models/AgentProject';
import { AgentTask } from '../../models/AgentTask';
import { listTaskAttachments, storeAttachment } from '../taskAttachments';
import { tasksBatchNode, tasksFinishNode, tasksQuietNode } from './taskBatchNodes';
import { taskCreateNode } from './nodes';

/**
 * «Накопилось 3 — или старшая ждёт сутки — делаем одним заходом, потом закрываем все».
 */

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function context(config: Record<string, unknown>, payload: Record<string, unknown> = {}): NodeContext {
  return {
    msg: { payload },
    config,
    specId: 'spec-1',
    runId: 'run-1',
    nodeId: 'node-1',
    logger: silentLogger,
    store: { get: async () => undefined, set: async () => {} },
    emit: () => {},
    host: { checkPermission: async () => true, resolveSecret: async () => undefined, notify: async () => {}, now: () => new Date() },
  };
}

type Result = { msg: WorkflowMsg; output?: string };

describe('agentiz.tasks.batch / agentiz.tasks.finish', () => {
  let sequelize: Sequelize;
  let projectId: string;
  let tmp: string;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-'));
    process.env.AGENTIZ_ATTACHMENTS_DIR = tmp;
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false, models: Object.values(agentizModels) as any[] });
  });
  afterAll(async () => {
    await sequelize.close();
    delete process.env.AGENTIZ_ATTACHMENTS_DIR;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await sequelize.sync({ force: true });
    projectId = (await AgentProject.create({ slug: 'op', name: 'open post', isActive: true } as any)).id;
  });

  let counter = 0;
  async function task(title: string, extra: Record<string, unknown> = {}): Promise<AgentTask> {
    counter += 1;
    return AgentTask.create({
      projectId,
      externalId: `local:${counter}`,
      title,
      description: `описание ${title}`,
      status: 'new',
      priority: 'normal',
      tags: ['telegram'],
      ...extra,
    } as any);
  }

  const batch = async (config: Record<string, unknown> = {}) =>
    (await tasksBatchNode.executor!.execute(context({ projectId, tags: 'telegram', ...config }))) as Result;

  it('waits while fewer than minCount fresh tasks exist and the oldest is young', async () => {
    await task('a');
    await task('b');
    const result = await batch();
    expect(result.output).toBe('wait');
    expect(await AgentTask.count()).toBe(2);
  });

  it('folds three tasks into one umbrella with every description and attachment', async () => {
    const a = await task('a');
    await task('b');
    await task('c');
    await task('not ours', { tags: ['other'] });
    await storeAttachment({ taskId: a.id, fileName: 'clip.mp4', mimeType: 'video/mp4', content: Buffer.from('video') });

    const result = await batch();
    expect(result.output).toBe('ready');
    const payload = result.msg.payload as Record<string, any>;
    expect(payload.count).toBe(3);
    expect(payload.sourceTaskIds).toHaveLength(3);

    const umbrella = await AgentTask.findByPk(payload.taskId);
    expect(umbrella!.tags).toEqual(['batch']);
    expect(umbrella!.description).toContain('## 1. a');
    expect(umbrella!.description).toContain('описание c');
    expect(umbrella!.description).toContain('Файлы: clip.mp4');
    const files = await listTaskAttachments(umbrella!.id);
    expect(files.map((file) => file.fileName)).toEqual(['clip.mp4']);

    const marked = await AgentTask.findAll({ where: { workflowStatus: 'в пачке' } });
    expect(marked).toHaveLength(3);
  });

  it('takes a single task once the oldest has waited longer than maxAgeHours', async () => {
    const old = await task('old');
    await AgentTask.update({ createdAt: new Date(Date.now() - 25 * 3_600_000) } as any, { where: { id: old.id }, silent: true } as any);
    const result = await batch();
    expect(result.output).toBe('ready');
    expect((result.msg.payload as any).count).toBe(1);
  });

  it('does not start a second batch while the previous one is in flight', async () => {
    await task('a'); await task('b'); await task('c');
    expect((await batch()).output).toBe('ready');
    await task('d'); await task('e'); await task('f');
    const second = await batch();
    expect(second.output).toBe('wait');
    expect((second.msg.payload as any).reason).toContain('предыдущая пачка');
  });

  it('finish/close marks every source and the umbrella done; finish/return puts sources back', async () => {
    await task('a'); await task('b'); await task('c');
    const ready = await batch();
    const payload = ready.msg.payload as Record<string, any>;

    await tasksFinishNode.executor!.execute(context({ action: 'return' }, payload));
    expect(await AgentTask.count({ where: { workflowStatus: 'в пачке' } })).toBe(0);
    expect((await AgentTask.findByPk(payload.batchTaskId))!.status).toBe('cancelled');

    const again = await batch();
    expect(again.output).toBe('ready');
    const second = again.msg.payload as Record<string, any>;
    await tasksFinishNode.executor!.execute(context({ comment: 'сделано' }, second));
    for (const id of [...second.sourceTaskIds, second.batchTaskId]) {
      const row = await AgentTask.findByPk(id);
      expect(row!.status).toBe('done');
      expect(row!.workflowStatus).toBe('закрыта');
    }
  });

  const ago = async (id: string, minutes: number) =>
    AgentTask.update({ createdAt: new Date(Date.now() - minutes * 60_000) } as any, { where: { id }, silent: true } as any);
  const quiet = async (config: Record<string, unknown> = {}) =>
    (await tasksQuietNode.executor!.execute(context({ projectId, tags: 'telegram', ...config }))) as Result;

  it('quiet: publishes done work only after an hour without new tasks and with nothing in flight', async () => {
    const done = await task('done', { status: 'done', workflowStatus: 'ждёт публикации' });
    await ago(done.id, 120);
    expect((await quiet()).output).toBe('ready');
    expect((await AgentTask.findByPk(done.id))!.workflowStatus).toBe('публикуется');
  });

  it('quiet → task.create keeps the list of tasks being published, so finish can close or return them', async () => {
    const done = await task('done', { status: 'done', workflowStatus: 'ждёт публикации' });
    await ago(done.id, 120);
    const ready = await quiet();
    const created = (await taskCreateNode.executor!.execute(context(
      { projectId, title: 'Публикация: {{payload.count}}', tags: 'publish' }, ready.msg.payload as Record<string, unknown>,
    ))) as Result;
    expect((created.msg.payload as any).sourceTaskIds).toEqual([done.id]);
  });

  it('quiet: a task that arrived 20 minutes ago holds the publication; a batch in flight too', async () => {
    const done = await task('done', { status: 'done', workflowStatus: 'ждёт публикации' });
    await ago(done.id, 120);
    const fresh = await task('fresh');
    await ago(fresh.id, 20);
    const held = await quiet();
    expect(held.output).toBe('wait');
    expect((held.msg.payload as any).reason).toContain('20 мин');

    await ago(fresh.id, 90);
    await AgentTask.update({ workflowStatus: 'в пачке' }, { where: { id: fresh.id } });
    expect((await quiet()).output).toBe('wait');
    expect((await AgentTask.findByPk(done.id))!.workflowStatus).toBe('ждёт публикации');
  });

  it('quiet: nothing to publish is a wait, and a publication in progress blocks a new batch', async () => {
    expect((await quiet()).output).toBe('wait');
    await task('a'); await task('b'); await task('c');
    await task('publishing', { status: 'done', workflowStatus: 'публикуется' });
    expect((await batch({ busyTexts: 'публикуется' })).output).toBe('wait');
  });

  it('finish/return with returnText puts the tasks back to the given status', async () => {
    const a = await task('a', { status: 'done', workflowStatus: 'публикуется' });
    await tasksFinishNode.executor!.execute(context({ action: 'return', returnText: 'ждёт публикации' }, { sourceTaskIds: [a.id] }));
    expect((await AgentTask.findByPk(a.id))!.workflowStatus).toBe('ждёт публикации');
  });

  it('readyText: takes only tasks a triage marked ready, even though their own run left them done', async () => {
    await task('a', { status: 'done', workflowStatus: 'готово к правке' });
    await task('b', { status: 'done', workflowStatus: 'готово к правке' });
    await task('c', { status: 'done', workflowStatus: 'готово к правке' });
    await task('waiting', { status: 'done', workflowStatus: 'ждём уточнения' });
    await task('untriaged');
    const result = await batch({ readyText: 'готово к правке' });
    expect(result.output).toBe('ready');
    expect((result.msg.payload as any).count).toBe(3);
  });
});
