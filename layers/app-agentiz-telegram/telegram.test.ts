import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nodeknit/app-adminizer', () => ({
  AdminizerField: (): PropertyDecorator => (_target: object, _key: string | symbol): void => {},
  AdminizerModel: (): ClassDecorator => (_target: Function): void => {},
  AbstractNotificationService: class {},
}));
import { Sequelize } from 'sequelize-typescript';
import { Sequelize as PlainSequelize } from 'sequelize';
import type { NodeContext } from '@nodeknit/app-workflow';
import * as agentizModels from '../app-agentiz/models';
import { AgentProject } from '../app-agentiz/models/AgentProject';
import { AgentTask } from '../app-agentiz/models/AgentTask';
import { listTaskAttachments } from '../app-agentiz/lib/taskAttachments';
import { forgetWorkflowEvents, useWorkflowEvents } from '../app-agentiz/lib/workflow/events';
import { AgentTelegramBatch, AgentTelegramBot, AgentTelegramChat, AgentTelegramLinkCode } from './models';
import { claimWindow, closeDueBatches, extractMessage, releaseWindow } from './lib/batches';
import { BOT_ROW_ID, secretMatches } from './lib/bot';
import { AGENTIZ_TELEGRAM_BATCH } from './lib/events';
import { telegramTaskNode } from './lib/nodes';
import { createLinkCode, handleUpdate, parseLinkCommand } from './lib/updates';
import { umzugExports } from './migrations/umzugExports';

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function context(config: Record<string, unknown>, payload: Record<string, unknown>): NodeContext {
  return {
    msg: { payload },
    config,
    specId: 's', runId: 'r', nodeId: 'n',
    logger: silentLogger,
    store: { get: async () => undefined, set: async () => {} },
    emit: () => {},
    host: { checkPermission: async () => true, resolveSecret: async () => undefined, notify: async () => {}, now: () => new Date() },
  };
}

/** A fake Bot API: records sendMessage, serves getFile/download for any file id. */
function fakeTelegram() {
  const sent: Array<{ chat_id: unknown; text: string }> = [];
  const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
    const method = String(url).split('/').pop();
    if (String(url).includes('/file/bot')) return new Response(Buffer.from('VIDEO-BYTES'));
    const body = init?.body ? JSON.parse(init.body) : {};
    if (method === 'sendMessage') sent.push(body);
    if (method === 'getFile') return Response.json({ ok: true, result: { file_path: `videos/${body.file_id}.mp4`, file_size: 11 } });
    if (method === 'getMe') return Response.json({ ok: true, result: { id: 1, is_bot: true, username: 'agentiz_ai_bot' } });
    return Response.json({ ok: true, result: true });
  });
  return { sent, fetchMock };
}

describe('telegram migrations', () => {
  it('replay on sqlite and leave chatId as the only unique column', async () => {
    const sequelize = new PlainSequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
    const context = sequelize.getQueryInterface();
    for (const migration of umzugExports) await migration.up({ context } as never);
    const indexes = await sequelize.query<{ name: string; sql: string | null }>(
      "select name, sql from sqlite_master where type='index' and tbl_name like 'agentiz_telegram%' and sql is not null",
      { type: 'SELECT' as never },
    );
    const unique = indexes.filter((index) => /UNIQUE/i.test(index.sql ?? '')).map((index) => index.name);
    expect(unique).toEqual(['agentiz_telegram_chats_chat']);
    await sequelize.close();
  });
});

describe('telegram bot', () => {
  let sequelize: Sequelize;
  let projectId: string;
  let tmp: string;
  let telegram: ReturnType<typeof fakeTelegram>;
  const emitted: Array<{ key: string; payload: any }> = [];

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-'));
    process.env.AGENTIZ_ATTACHMENTS_DIR = path.join(tmp, 'attachments');
    process.env.AGENTIZ_TELEGRAM_FILES_DIR = path.join(tmp, 'telegram');
    process.env.AGENTIZ_TELEGRAM_BOT_TOKEN = '123:ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    sequelize = new Sequelize({
      dialect: 'sqlite', storage: ':memory:', logging: false,
      models: [...Object.values(agentizModels) as any[], AgentTelegramBot, AgentTelegramChat, AgentTelegramLinkCode, AgentTelegramBatch],
    });
    useWorkflowEvents({ emitter: { emit: (key: string, payload: unknown) => emitted.push({ key, payload }) } });
  });
  afterAll(async () => {
    forgetWorkflowEvents();
    await sequelize.close();
    for (const key of ['AGENTIZ_ATTACHMENTS_DIR', 'AGENTIZ_TELEGRAM_FILES_DIR', 'AGENTIZ_TELEGRAM_BOT_TOKEN']) delete process.env[key];
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await sequelize.sync({ force: true });
    projectId = (await AgentProject.create({ slug: 'open-post', name: 'open post', isActive: true } as any)).id;
    emitted.length = 0;
    telegram = fakeTelegram();
    vi.stubGlobal('fetch', telegram.fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  const group = { id: -1001234, type: 'supergroup', title: 'bg' };
  let messageId = 100;
  const message = (extra: Record<string, unknown>) => ({
    update_id: messageId,
    message: { message_id: ++messageId, date: Math.floor(Date.now() / 1000), chat: group, from: { id: 7, first_name: 'Иван' }, ...extra },
  });

  it('parses link commands with and without the bot name', () => {
    expect(parseLinkCommand('/start ABCD2345')).toBe('ABCD2345');
    expect(parseLinkCommand('/link@agentiz_ai_bot abcd2345')).toBe('ABCD2345');
    expect(parseLinkCommand('/link')).toBeNull();
    expect(parseLinkCommand('привет /link ABCD2345')).toBeNull();
  });

  it('ignores a chat nobody linked', async () => {
    expect(await handleUpdate(message({ text: 'сделайте кнопку' }))).toBe('ignored_unlinked');
    expect(await AgentTelegramBatch.count()).toBe(0);
  });

  it('links a chat by a one-time code, and the code does not work twice', async () => {
    const code = await createLinkCode(projectId, 'test');
    expect(await handleUpdate(message({ text: `/start@agentiz_ai_bot ${code.code}` }))).toBe('linked');
    const chat = await AgentTelegramChat.findOne({ where: { chatId: String(group.id) } });
    expect(chat!.projectId).toBe(projectId);
    expect(chat!.title).toBe('bg');
    expect(telegram.sent.at(-1)!.text).toContain('Код подтверждён');
    expect(telegram.sent.at(-1)!.text).toContain('open post');

    expect(await handleUpdate(message({ text: `/link ${code.code}` }))).toBe('link_rejected');
  });

  it('gathers messages of the window into one batch, closes it, downloads the video and raises the event', async () => {
    await AgentTelegramChat.create({ chatId: String(group.id), projectId, title: 'bg', chatType: 'supergroup', linkedBy: null, isActive: true, lastMessageAt: null });

    expect(await handleUpdate(message({ text: 'Поменять цвет кнопки\nна синий' }))).toBe('appended');
    await handleUpdate(message({ caption: 'вот как сейчас', video: { file_id: 'vid1', file_unique_id: 'u1', file_size: 11, mime_type: 'video/mp4' } }));
    await handleUpdate(message({ new_chat_title: 'служебное' }));
    expect(await AgentTelegramBatch.count()).toBe(1);

    expect(await closeDueBatches(new Date())).toBe(0);
    expect(await closeDueBatches(new Date(Date.now() + 6 * 60_000))).toBe(1);

    const batch = (await AgentTelegramBatch.findOne())!;
    expect(batch.status).toBe('closed');
    expect(batch.messages).toHaveLength(2);
    expect(batch.files![0].storagePath).toBeTruthy();

    expect(emitted).toHaveLength(1);
    expect(emitted[0].key).toBe(AGENTIZ_TELEGRAM_BATCH);
    expect(emitted[0].payload.projectId).toBe(projectId);
    expect(emitted[0].payload.title).toBe('Поменять цвет кнопки');
    expect(emitted[0].payload.text).toContain('**Иван**');
    expect(emitted[0].payload.fileCount).toBe(1);

    // The graph's usual next node: a task with the text and the video attached, once.
    const run = () => telegramTaskNode.executor!.execute(context({}, emitted[0].payload));
    const first = await run() as { msg: { payload: any } };
    const taskId = first.msg.payload.taskId;
    const task = await AgentTask.findByPk(taskId);
    expect(task!.tags).toEqual(['telegram']);
    expect(task!.description).toContain('вот как сейчас');
    const files = await listTaskAttachments(taskId);
    expect(files).toHaveLength(1);
    expect(files[0].sizeBytes).toBe('VIDEO-BYTES'.length);
    expect(telegram.sent.at(-1)!.text).toBe('Задача создана: Поменять цвет кнопки');

    const second = await run() as { msg: { payload: any } };
    expect(second.msg.payload.taskId).toBe(taskId);
    expect(await AgentTask.count()).toBe(1);
  });

  it('a message after the window opens a new batch', async () => {
    await AgentTelegramChat.create({ chatId: String(group.id), projectId, title: 'bg', chatType: 'supergroup', linkedBy: null, isActive: true, lastMessageAt: null });
    await handleUpdate(message({ text: 'первое' }));
    await closeDueBatches(new Date(Date.now() + 6 * 60_000));
    await handleUpdate(message({ text: 'второе' }));
    expect(await AgentTelegramBatch.count({ where: { status: 'open' } })).toBe(1);
    expect(await AgentTelegramBatch.count({ where: { status: 'closed' } })).toBe(1);
  });

  it('takes the window from the bound trigger nodes, the shortest one when several cover the chat', async () => {
    await AgentTelegramChat.create({ chatId: String(group.id), projectId, title: 'bg', chatType: 'supergroup', linkedBy: null, isActive: true, lastMessageAt: null });
    claimWindow('flow:a', { projectId, chatIds: [], windowMs: 30 * 60_000 });
    claimWindow('flow:b', { projectId: 'other-project', chatIds: [], windowMs: 60_000 });
    try {
      await handleUpdate(message({ text: 'первое' }));
      let batch = (await AgentTelegramBatch.findOne())!;
      expect(new Date(batch.closesAt).getTime() - new Date(batch.openedAt).getTime()).toBe(30 * 60_000);
      // Another project's 1-minute flow is not this chat's business; a second flow here is.
      expect(await closeDueBatches(new Date(Date.now() + 6 * 60_000))).toBe(0);

      claimWindow('flow:c', { projectId, chatIds: [String(group.id)], windowMs: 10 * 60_000 });
      await closeDueBatches(new Date(Date.now() + 31 * 60_000));
      await handleUpdate(message({ text: 'второе' }));
      batch = (await AgentTelegramBatch.findOne({ where: { status: 'open' } }))!;
      expect(new Date(batch.closesAt).getTime() - new Date(batch.openedAt).getTime()).toBe(10 * 60_000);
    } finally {
      for (const key of ['flow:a', 'flow:b', 'flow:c']) releaseWindow(key);
    }
  });

  it('extracts the largest photo and keeps the caption', () => {
    const extracted = extractMessage({
      message_id: 5, date: 1, from: { first_name: 'A' }, caption: 'макет',
      photo: [{ file_id: 's', file_unique_id: 's' }, { file_id: 'l', file_unique_id: 'l', file_size: 900 }],
    });
    expect(extracted!.media!.fileId).toBe('l');
    expect(extracted!.text).toBe('макет');
  });

  it('checks the webhook secret', async () => {
    await AgentTelegramBot.create({ id: BOT_ROW_ID, token: null, webhookSecret: 's3cret', username: null, botUserId: null, webhookUrl: null, webhookSetAt: null, lastUpdateAt: null, lastError: null });
    expect(await secretMatches('s3cret')).toBe(true);
    expect(await secretMatches('nope!!')).toBe(false);
    expect(await secretMatches(undefined)).toBe(false);
  });

  it('a bot removed from the chat stops listening to it', async () => {
    await AgentTelegramChat.create({ chatId: String(group.id), projectId, title: 'bg', chatType: 'supergroup', linkedBy: null, isActive: true, lastMessageAt: null });
    await handleUpdate({ update_id: 1, my_chat_member: { chat: group, new_chat_member: { status: 'kicked' } } });
    expect(await handleUpdate(message({ text: 'ещё' }))).toBe('ignored_unlinked');
  });
});
