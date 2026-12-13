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
import { attachmentDiskPath, listTaskAttachments } from '../app-agentiz/lib/taskAttachments';
import { forgetWorkflowEvents, useWorkflowEvents } from '../app-agentiz/lib/workflow/events';
import { AgentMediaSettings, AgentTelegramBatch, AgentTelegramBot, AgentTelegramChat, AgentTelegramLinkCode, AgentTelegramThread } from './models';
import { AgentTaskComment } from '../app-agentiz/models/AgentTaskComment';
import { storeAttachment } from '../app-agentiz/lib/taskAttachments';
import { telegramAskNode } from './lib/askNode';
import { AgentApprovalRequest } from '../app-agentiz/models/AgentApprovalRequest';
import { ApprovalService } from '../app-agentiz/services/ApprovalService';
import { answerFromInbox } from './lib/inbox';
import { registerApprovalDecidedListener, unregisterApprovalDecidedListener } from '../app-agentiz/lib/approvalListeners';
import { analyze, originalReference } from './lib/mediaNode';
import { execFileSync } from 'child_process';
import { claimWindow, closeDueBatches, extractMessage, releaseWindow } from './lib/batches';
import { BOT_ROW_ID, secretMatches } from './lib/bot';
import { AGENTIZ_TELEGRAM_BATCH, AGENTIZ_TELEGRAM_QUESTION } from './lib/events';
import { sectionOf, telegramSendNode } from './lib/sendNode';
import { assignNumber, telegramTaskNode } from './lib/nodes';
import { createLinkCode, handleUpdate, isForce, parseLinkCommand } from './lib/updates';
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
  const fetchMock = vi.fn(async (url: string, init?: { body?: unknown }) => {
    const method = String(url).split('/').pop();
    if (String(url).includes('/file/bot')) return new Response(Buffer.from('VIDEO-BYTES'));
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (method === 'sendMessage') { sent.push(body); return Response.json({ ok: true, result: { message_id: 9000 + sent.length } }); }
    if (String(url).endsWith('/audio/transcriptions')) return Response.json({ text: 'кнопка не нажимается' });
    if (method === 'getFile') return Response.json({ ok: true, result: { file_path: `videos/${body.file_id}.mp4`, file_size: 11 } });
    if (method === 'getMe') return Response.json({ ok: true, result: { id: 1, is_bot: true, username: 'agentiz_ai_bot' } });
    return Response.json({ ok: true, result: true });
  });
  return { sent, fetchMock };
}

describe('telegram migrations', () => {
  it('replay on sqlite; only chatId, (chatId, messageId) of a thread and (projectId, number) of a batch are unique', async () => {
    const sequelize = new PlainSequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
    const context = sequelize.getQueryInterface();
    for (const migration of umzugExports) await migration.up({ context } as never);
    const indexes = await sequelize.query<{ name: string; sql: string | null }>(
      "select name, sql from sqlite_master where type='index' and tbl_name like 'agentiz_telegram%' and sql is not null",
      { type: 'SELECT' as never },
    );
    const unique = indexes.filter((index) => /UNIQUE/i.test(index.sql ?? '')).map((index) => index.name);
    expect(unique.sort()).toEqual(['agentiz_telegram_batches_project_number', 'agentiz_telegram_chats_chat', 'agentiz_telegram_threads_message']);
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
      models: [...Object.values(agentizModels) as any[], AgentTelegramBot, AgentTelegramChat, AgentTelegramLinkCode, AgentTelegramBatch, AgentTelegramThread, AgentMediaSettings],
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
    expect(telegram.sent.at(-1)!.text).toContain('Задача №1 создана: Поменять цвет кнопки');
    expect(task!.title).toBe('№1 · Поменять цвет кнопки');
    expect(task!.description).toContain('задача №1');
    // The staged copy was a hand-over only: gone once the task owns the file.
    expect(fs.existsSync(path.join(process.env.AGENTIZ_TELEGRAM_FILES_DIR!, batch.id))).toBe(false);
    expect((await AgentTelegramBatch.findByPk(batch.id))!.files![0].removed).toBe(true);

    const second = await run() as { msg: { payload: any } };
    expect(second.msg.payload.taskId).toBe(taskId);
    expect(await AgentTask.count()).toBe(1);
  });

  it('local Bot API: getFile answers an absolute path — the file is copied from disk, over 25 MB, and removed there', async () => {
    await AgentTelegramChat.create({ chatId: String(group.id), projectId, title: 'bg', chatType: 'supergroup', linkedBy: null, isActive: true, lastMessageAt: null });
    const serverFile = path.join(tmp, 'bot-api', 'videos', 'big.mp4');
    fs.mkdirSync(path.dirname(serverFile), { recursive: true });
    const size = 30 * 1024 * 1024;
    fs.writeFileSync(serverFile, Buffer.alloc(size, 7));
    const base = telegram.fetchMock.getMockImplementation()!;
    telegram.fetchMock.mockImplementation(async (url: string, init?: { body?: unknown }) => {
      if (String(url).endsWith('/getFile')) return Response.json({ ok: true, result: { file_path: serverFile, file_size: size } });
      if (String(url).includes('/file/bot')) throw new Error('a local server file must not be fetched over HTTP');
      return base(url, init);
    });

    await handleUpdate(message({ caption: 'большое видео', video: { file_id: 'big1', file_unique_id: 'ub', file_size: size, mime_type: 'video/mp4' } }));
    await closeDueBatches(new Date(Date.now() + 6 * 60_000));
    const batch = (await AgentTelegramBatch.findOne())!;
    expect(batch.files![0].error).toBeUndefined();
    expect(batch.files![0].size).toBe(size);
    expect(fs.existsSync(serverFile)).toBe(false);

    const result = await telegramTaskNode.executor!.execute(context({}, emitted[0].payload)) as { msg: { payload: any } };
    const files = await listTaskAttachments(result.msg.payload.taskId);
    expect(files).toHaveLength(1);
    expect(files[0].sizeBytes).toBe(size);
    expect(fs.statSync(attachmentDiskPath(files[0])).size).toBe(size);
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
    expect(extracted!.fromUserId).toBeUndefined();
    const sender = extractMessage({ message_id: 6, date: 1, from: { id: 77, first_name: 'Оля', username: 'olya' }, text: 'x' });
    expect(sender!.fromUserId).toBe(77);
    expect(sender!.fromUsername).toBe('olya');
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

  it('a reply to the bot\'s note lands in the task as a human comment, not a new batch', async () => {
    await AgentTelegramChat.create({ chatId: String(group.id), projectId, title: 'bg', chatType: 'group', linkedBy: null, isActive: true, lastMessageAt: null });
    const task = await AgentTask.create({ projectId, externalId: 'local:t1', title: 'Кнопка', status: 'new', priority: 'normal', tags: ['telegram'] } as any);
    await AgentTelegramThread.create({ chatId: String(group.id), messageId: 777, taskId: task.id, kind: 'question', text: 'какая кнопка?', answeredAt: null });

    expect(await handleUpdate(message({ text: 'синяя, внизу', reply_to_message: { message_id: 777 } }))).toBe('answered');
    expect(await AgentTelegramBatch.count()).toBe(0);
    const comments = await AgentTaskComment.findAll({ where: { taskId: task.id } });
    expect(comments.some((comment) => comment.authorKind === 'human' && comment.body.includes('синяя, внизу'))).toBe(true);
    expect((await AgentTelegramThread.findOne())!.answeredAt).not.toBeNull();
    expect(telegram.sent.at(-1)!.text).toContain('Принял');
  });

  it('a reply about a finished but unpublished task is a correction in that task, and wakes the round', async () => {
    await AgentTelegramChat.create({ chatId: String(group.id), projectId, title: 'bg', chatType: 'group', linkedBy: null, isActive: true, lastMessageAt: null });
    const task = await AgentTask.create({ projectId, externalId: 'local:t2', title: 'Время', status: 'done', workflowStatus: 'ждёт публикации', priority: 'normal', tags: ['telegram'] } as any);
    await AgentTelegramThread.create({ chatId: String(group.id), messageId: 778, taskId: task.id, kind: 'note', text: 'Время', answeredAt: null });

    expect(await handleUpdate(message({ text: 'ещё секунды', reply_to_message: { message_id: 778 } }))).toBe('answered');
    expect(await AgentTelegramBatch.count()).toBe(0);
    const comment = (await AgentTaskComment.findAll({ where: { taskId: task.id } })).find((item) => item.body.includes('ещё секунды'))!;
    expect(comment.body).toContain('Корректировка из Telegram');
    expect(comment.body).toContain('ложится на сделанное');
    expect((comment.meta as any).silent).toBeUndefined();
  });

  it('a reply about a published task makes a new one that carries the old one\'s context', async () => {
    await AgentTelegramChat.create({ chatId: String(group.id), projectId, title: 'bg', chatType: 'group', linkedBy: null, isActive: true, lastMessageAt: null });
    const old = await AgentTask.create({ projectId, externalId: 'local:t3', title: '№12 · Произвольное время', description: 'Хочу выбирать любое время', status: 'done', workflowStatus: 'опубликовано', priority: 'normal', tags: ['telegram'] } as any);
    const other = await AgentTask.create({ projectId, externalId: 'local:t4', title: '№11 · Часовой пояс', status: 'done', workflowStatus: 'опубликовано', priority: 'normal', tags: ['telegram'] } as any);
    await AgentTelegramBatch.create({ chatId: String(group.id), projectId, status: 'closed', openedAt: new Date(), closesAt: new Date(), closedAt: new Date(), taskId: old.id, number: 12, error: null, messages: [], files: null } as any);
    await AgentTelegramThread.create({ chatId: String(group.id), messageId: 900, taskId: old.id, kind: 'published', text: `${other.id},${old.id}`, answeredAt: null });

    expect(await handleUpdate(message({ text: 'переформат как на админке', reply_to_message: { message_id: 900 } }))).toBe('appended');
    expect(telegram.sent.at(-1)!.text).toContain('уже опубликована');
    expect(await AgentTaskComment.count({ where: { taskId: old.id } })).toBe(0);
    await closeDueBatches(new Date(Date.now() + 6 * 60_000));
    const done = await telegramTaskNode.executor!.execute(context({}, emitted.at(-1)!.payload)) as { msg: { payload: any }; output?: string };
    expect(done.output ?? 'out').toBe('out');
    expect(done.msg.payload.taskId).not.toBe(old.id);
    const created = (await AgentTask.findByPk(done.msg.payload.taskId))!;
    expect(created.description).toContain('продолжение задачи №12');
    expect(created.description).toContain('Хочу выбирать любое время');
    expect(created.description).toContain('переформат как на админке');
  });

  it('a continuation gets its own batch, and a number outside the published list is looked up, not swapped', async () => {
    await AgentTelegramChat.create({ chatId: String(group.id), projectId, title: 'bg', chatType: 'group', linkedBy: null, isActive: true, lastMessageAt: null });
    const listed = await AgentTask.create({ projectId, externalId: 'local:t5', title: '№11 · А', status: 'done', workflowStatus: 'опубликовано в main', priority: 'normal', tags: ['telegram'] } as any);
    const older = await AgentTask.create({ projectId, externalId: 'local:t6', title: '№9 · Б', status: 'done', workflowStatus: 'опубликовано', priority: 'normal', tags: ['telegram'] } as any);
    await AgentTelegramBatch.create({ chatId: String(group.id), projectId, status: 'closed', openedAt: new Date(), closesAt: new Date(), closedAt: new Date(), taskId: older.id, number: 9, error: null, messages: [], files: null } as any);
    await AgentTelegramThread.create({ chatId: String(group.id), messageId: 901, taskId: listed.id, kind: 'published', text: listed.id, answeredAt: null });

    expect(await handleUpdate(message({ text: 'просто пишу в чат' }))).toBe('appended');
    expect(await handleUpdate(message({ text: 'по №9 ещё поправь', reply_to_message: { message_id: 901 } }))).toBe('appended');
    const batches = await AgentTelegramBatch.findAll({ where: { status: 'open' } });
    expect(batches).toHaveLength(2);
    expect(batches.find((batch) => batch.messages.some((item) => item.continuesTaskId))!.messages[0].continuesTaskId).toBe(older.id);
  });

  it('inbox: a question is also a request; an answer in the panel reaches the task and the chat, an answer in the chat closes the request', async () => {
    const chat = await AgentTelegramChat.create({ chatId: String(group.id), projectId, title: 'bg', chatType: 'group', linkedBy: null, isActive: true, lastMessageAt: null });
    const ask = async (name: string) => {
      const task = await AgentTask.create({ projectId, externalId: `local:${name}`, title: name, status: 'done', priority: 'normal', tags: ['telegram'] } as any);
      await AgentTelegramBatch.create({ chatId: chat.chatId, projectId, status: 'closed', openedAt: new Date(), closesAt: new Date(), closedAt: new Date(), taskId: task.id, number: 1, error: null, messages: [{ messageId: 5, date: new Date().toISOString(), from: 'Иван', text: 'x', media: null }], files: null } as any);
      await telegramAskNode.executor!.execute(context({ inbox: true }, { taskId: task.id, verdictReason: 'Какая кнопка?' }));
      return task;
    };
    registerApprovalDecidedListener('test-telegram', (approval, answer) => answerFromInbox(approval, answer));
    try {
      const task = await ask('Кнопка');
      const request = (await AgentApprovalRequest.findOne({ where: { taskId: task.id, status: 'pending' } }))!;
      expect(request).toMatchObject({ category: 'Уточнения из Telegram', nodeId: 'telegram.ask', question: 'Какая кнопка?' });
      // The same question again refreshes the row, it does not pile up.
      await telegramAskNode.executor!.execute(context({ inbox: true }, { taskId: task.id, verdictReason: 'Какая именно кнопка?' }));
      expect(await AgentApprovalRequest.count({ where: { taskId: task.id, status: 'pending' } })).toBe(1);

      await ApprovalService.decide({ approvalId: request.id, decision: 'approved', comment: 'синяя, внизу', actor: { id: 1, isAdministrator: true, fullName: 'Иван' } } as any);
      const comment = (await AgentTaskComment.findAll({ where: { taskId: task.id } })).find((item) => item.body.includes('синяя, внизу'))!;
      expect(comment.authorKind).toBe('human');
      expect((comment.meta as any).silent).toBeUndefined();
      expect(telegram.sent.at(-1)!.text).toContain('Вопрос решён в панели');
      expect((await AgentTelegramThread.findOne({ where: { taskId: task.id, kind: 'question' }, order: [['createdAt', 'DESC']] }))!.answeredAt).not.toBeNull();

      // The other way: a reply in the chat closes the request.
      const second = await ask('Цвет');
      const thread = (await AgentTelegramThread.findOne({ where: { taskId: second.id, kind: 'question' } }))!;
      expect(await handleUpdate(message({ text: 'зелёный', reply_to_message: { message_id: thread.messageId } }))).toBe('answered');
      expect(await AgentApprovalRequest.count({ where: { taskId: second.id, status: 'pending' } })).toBe(0);
    } finally {
      unregisterApprovalDecidedListener('test-telegram');
    }
  });

  it('send: a stuck thing is one request in the inbox, refreshed by a repeat and closed by the success', async () => {
    const send = (config: Record<string, unknown>, payload: Record<string, unknown>) => telegramSendNode.executor!.execute(context({ text: 'Публикация не прошла: {{payload.error}}', ...config }, { projectId, chatId: String(group.id), ...payload }));
    await AgentTelegramChat.create({ chatId: String(group.id), projectId, title: 'bg', chatType: 'group', linkedBy: null, isActive: true, lastMessageAt: null });
    await send({ inboxCategory: 'Застряло: публикация' }, { error: 'конфликт' });
    await send({ inboxCategory: 'Застряло: публикация' }, { error: 'сеть' });
    const rows = await AgentApprovalRequest.findAll({ where: { projectId, status: 'pending' } });
    expect(rows).toHaveLength(1);
    expect(rows[0].category).toBe('Застряло: публикация');
    expect(rows[0].question).toContain('сеть');
    await send({ closeInboxCategory: 'Застряло: публикация', text: 'Влито' }, {});
    expect(await AgentApprovalRequest.count({ where: { projectId, status: 'pending' } })).toBe(0);
  });

  it('a message that only tags somebody is left alone — no comment, no reply, no batch', async () => {
    await AgentTelegramChat.create({ chatId: String(group.id), projectId, title: 'bg', chatType: 'group', linkedBy: null, isActive: true, lastMessageAt: null });
    const task = await AgentTask.create({ projectId, externalId: 'local:t1m', title: 'Кнопка', status: 'new', priority: 'normal', tags: ['telegram'] } as any);
    await AgentTelegramThread.create({ chatId: String(group.id), messageId: 778, taskId: task.id, kind: 'question', text: 'какая кнопка?', answeredAt: null });
    const sentBefore = telegram.sent.length;

    const tag = { text: '@olya', entities: [{ type: 'mention', offset: 0, length: 5 }], reply_to_message: { message_id: 778 } };
    expect(await handleUpdate(message(tag))).toBe('ignored_mention');
    // A person without a username is tagged by name, with no "@" in the text.
    const byName = { text: 'Оля Петрова, ?', entities: [{ type: 'text_mention', offset: 0, length: 11, user: { id: 5 } }], reply_to_message: { message_id: 778 } };
    expect(await handleUpdate(message(byName))).toBe('ignored_mention');
    expect(await handleUpdate(message({ text: '@olya @petr', entities: [{ type: 'mention', offset: 0, length: 5 }, { type: 'mention', offset: 6, length: 5 }] }))).toBe('ignored_mention');
    expect(await AgentTaskComment.count({ where: { taskId: task.id } })).toBe(0);
    expect(await AgentTelegramBatch.count()).toBe(0);
    expect(telegram.sent.length).toBe(sentBefore);
    expect((await AgentTelegramThread.findOne({ where: { messageId: 778 } }))!.answeredAt).toBeNull();

    // A tag with words is an answer as before.
    const withWords = { text: '@olya синяя, внизу', entities: [{ type: 'mention', offset: 0, length: 5 }], reply_to_message: { message_id: 778 } };
    expect(await handleUpdate(message(withWords))).toBe('answered');
  });

  it('ask: sends the verdict reason to the chat as a reply and parks the task', async () => {
    const task = await AgentTask.create({ projectId, externalId: 'local:t2', title: 'Видео', status: 'done', priority: 'normal', tags: ['telegram'] } as any);
    await AgentTelegramBatch.create({ chatId: String(group.id), projectId, status: 'closed', openedAt: new Date(), closesAt: new Date(), closedAt: new Date(),
      messages: [{ messageId: 55, date: new Date().toISOString(), from: 'Иван', text: 'тут баг', media: null }], files: [], taskId: task.id, error: null });
    await telegramAskNode.executor!.execute(context({}, { taskId: task.id, verdictReason: 'На каком экране это происходит?' }));
    expect(telegram.sent.at(-1)!.text).toContain('На каком экране это происходит?');
    expect((await AgentTask.findByPk(task.id))!.workflowStatus).toBe('ждём уточнения');
    const thread = await AgentTelegramThread.findOne({ where: { taskId: task.id } });
    expect(thread!.kind).toBe('question');
    // Addressed to whoever brought the task (no username here: plain name, no id to mention by).
    expect(telegram.sent.at(-1)!.text.startsWith('Иван, ❓ уточнение')).toBe(true);
  });

  it('a message mentioning the bot is a question to it — raised as an event, never batched', async () => {
    await AgentTelegramChat.create({ chatId: String(group.id), projectId, title: 'bg', chatType: 'group', linkedBy: null, isActive: true, lastMessageAt: null });
    await AgentTelegramBot.create({ id: BOT_ROW_ID, token: null, webhookSecret: 's', username: 'agentiz_ai_bot', botUserId: '1', webhookUrl: null, webhookSetAt: null, lastUpdateAt: null, lastError: null });
    const ask = { text: '@agentiz_ai_bot какие задачи ещё висят?', entities: [{ type: 'mention', offset: 0, length: 15 }] };
    expect(await handleUpdate(message(ask))).toBe('question');
    expect(emitted.at(-1)!.key).toBe(AGENTIZ_TELEGRAM_QUESTION);
    expect(emitted.at(-1)!.payload).toMatchObject({ projectId, text: 'какие задачи ещё висят?', fromUserId: 7 });
    expect(await AgentTelegramBatch.count()).toBe(0);

    // Somebody else's mention is ordinary chat text; a lone bot mention is nothing.
    expect(await handleUpdate(message({ text: '@agentiz_ai_bot_fan глянь', entities: [{ type: 'mention', offset: 0, length: 19 }] }))).toBe('appended');
    expect(await handleUpdate(message({ text: '@agentiz_ai_bot', entities: [{ type: 'mention', offset: 0, length: 15 }] }))).toBe('ignored_mention');

    // A reply to the bot's answer is the next question of the conversation.
    const task = await AgentTask.create({ projectId, externalId: 'local:q1', title: 'Вопрос', status: 'done', priority: 'normal', tags: ['question'] } as any);
    await AgentTelegramThread.create({ chatId: String(group.id), messageId: 901, taskId: task.id, kind: 'answer', text: 'Висят №1 и №2', answeredAt: null });
    expect(await handleUpdate(message({ text: 'а что с №2?', reply_to_message: { message_id: 901 } }))).toBe('question');
    expect(emitted.at(-1)!.payload).toMatchObject({ text: 'а что с №2?', previousAnswer: 'Висят №1 и №2', previousTaskId: task.id });
  });

  it('send: answers the question message in its chat and records the thread', async () => {
    const result = await telegramSendNode.executor!.execute(context(
      { text: 'Ответ: {{payload.summary}}', reply: true, thread: 'answer' },
      { chatId: '-42', messageId: 77, taskId: 'task-q', summary: 'висят две задачи' },
    )) as any;
    const sent = telegram.sent.at(-1) as any;
    expect([sent.chat_id, sent.text, sent.reply_parameters.message_id]).toEqual(['-42', 'Ответ: висят две задачи', 77]);
    expect(result.msg.payload.sentMessageIds).toHaveLength(1);
    expect((await AgentTelegramThread.findOne({ where: { taskId: 'task-q' } }))!.kind).toBe('answer');

    // No chat in the payload: every active chat of the project.
    await AgentTelegramChat.create({ chatId: '-500', projectId, title: 'a', chatType: 'group', linkedBy: null, isActive: true, lastMessageAt: null });
    await AgentTelegramChat.create({ chatId: '-501', projectId, title: 'b', chatType: 'group', linkedBy: null, isActive: false, lastMessageAt: null });
    const before = telegram.sent.length;
    await telegramSendNode.executor!.execute(context({ text: 'Вышла версия' }, { projectId }));
    expect(telegram.sent.slice(before).map((item: any) => item.chat_id)).toEqual(['-500']);
  });

  it('media: cuts frames and a storyboard out of a real video, transcribes its sound, and is idempotent', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vid-'));
    const video = path.join(work, 'clip.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=8:size=320x240:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8',
      '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', video]);
    await AgentMediaSettings.create({ id: 'default', apiKey: 'sk-test-key-long-enough-0000', model: null, baseUrl: null, language: null, lastError: null });
    const task = await AgentTask.create({ projectId, externalId: 'local:t3', title: 'Видео', description: 'смотри видео', status: 'new', priority: 'normal', tags: ['telegram'] } as any);
    await storeAttachment({ taskId: task.id, fileName: 'clip.mp4', mimeType: 'video/mp4', content: fs.readFileSync(video) });

    const result = await analyze({ msg: { payload: { taskId: task.id } }, logger: silentLogger });
    expect((result.payload as any).mediaCount).toBe(1);
    expect((result.payload as any).transcript).toContain('кнопка не нажимается');
    const names = (await listTaskAttachments(task.id)).map((file) => file.fileName);
    // The heavy original is gone, what the agent works from stays.
    expect(names).not.toContain('clip.mp4');
    expect(names).toContain('clip-storyboard.jpg');
    expect(names).toContain('clip-transcript.txt');
    expect(names.filter((name) => /^clip-frame-\d\d-at-\d\dm\d\ds\.jpg$/.test(name)).length).toBeGreaterThanOrEqual(3);
    const description = (await AgentTask.findByPk(task.id))!.description!;
    expect(description).toContain('смотри видео');
    expect(description).toMatch(/> \[00:00–00:0\d\] кнопка не нажимается \(кадры /);
    expect(description).toContain('оригинал удалён после разбора');

    const again = await analyze({ msg: { payload: { taskId: task.id } }, logger: silentLogger });
    expect((again.payload as any).mediaCount).toBe(0);
    expect((await listTaskAttachments(task.id)).length).toBe(names.length);
    fs.rmSync(work, { recursive: true, force: true });
  }, 60_000);

  it('a batch about an existing task joins it — by number, same file or same link — and makes no new one', async () => {
    const make = async (messages: any[]) => {
      const batch = await AgentTelegramBatch.create({ chatId: '-100', projectId, status: 'closed', openedAt: new Date(), closesAt: new Date(), closedAt: new Date(), messages, files: [], taskId: null, error: null });
      const result: any = await telegramTaskNode.executor!.execute!({ msg: { payload: { batchId: batch.id } }, config: {}, logger: silentLogger } as unknown as NodeContext);
      return { output: result.output ?? 'out', taskId: result.msg.payload.taskId as string };
    };
    const message = (messageId: number, text: string, unique?: string) => ({
      messageId, date: new Date().toISOString(), from: 'Иван', text,
      media: unique ? { kind: 'video', fileId: `f${messageId}`, fileUniqueId: unique, fileName: 'a.mp4', mimeType: 'video/mp4', size: 1 } : null,
    });
    const first = await make([message(1, 'не жмётся кнопка https://example.org/post/7?utm_source=x', 'same-video')]);
    expect(first.output).toBe('out');

    expect(await make([message(2, '', 'same-video')])).toEqual({ output: 'attached', taskId: first.taskId });
    expect(await make([message(3, 'смотри https://www.example.org/post/7/')])).toEqual({ output: 'attached', taskId: first.taskId });
    expect(await make([message(4, 'к задаче 1: ещё и на айпаде')])).toEqual({ output: 'attached', taskId: first.taskId });
    expect(await make([message(5, '#1 и тут')])).toEqual({ output: 'attached', taskId: first.taskId });
    expect((await make([message(6, 'другое: https://example.org', 'other')])).output).toBe('out');

    // The bare file said nothing new; the three with words became comments.
    const comments = await AgentTaskComment.findAll({ where: { taskId: first.taskId } });
    expect(comments.filter((c) => (c.meta as any)?.kind === 'telegram.reply').map((c) => c.body.split('\n\n')[1])).toHaveLength(3);
  });

  it('«force» in reply to «такой файл уже есть» re-downloads that batch and makes a task of it anyway', async () => {
    await AgentTelegramChat.create({ chatId: String(group.id), projectId, title: 'bg', chatType: 'supergroup', linkedBy: null, isActive: true, lastMessageAt: null });
    const sendVideo = async (minutesAhead: number) => {
      await handleUpdate(message({ video: { file_id: `vid${minutesAhead}`, file_unique_id: 'same-video', file_size: 11, mime_type: 'video/mp4', file_name: 'rec.mp4' } }));
      await closeDueBatches(new Date(Date.now() + minutesAhead * 60_000));
      return telegramTaskNode.executor!.execute(context({}, emitted.at(-1)!.payload)) as Promise<{ msg: { payload: any }; output?: string }>;
    };
    const first = await sendVideo(6);
    const again = await sendVideo(12);
    expect(again.output).toBe('attached');
    expect(again.msg.payload.taskId).toBe(first.msg.payload.taskId);
    const note = telegram.sent.at(-1) as any;
    expect(note.text).toContain('Такой файл уже есть — задача №1');
    expect(note.text).toContain('force');
    const thread = (await AgentTelegramThread.findOne({ where: { kind: 'duplicate' } }))!;
    const joined = (await AgentTelegramBatch.findByPk(thread.text!))!;
    expect(fs.existsSync(path.join(process.env.AGENTIZ_TELEGRAM_FILES_DIR!, joined.id))).toBe(false);

    // Not a command: an ordinary reply still goes into the task.
    expect(await handleUpdate(message({ text: 'ок', reply_to_message: { message_id: thread.messageId } }))).toBe('answered');
    expect(isForce('Force!')).toBe(true);
    expect(isForce('@agentiz_ai_bot форс')).toBe(true);
    expect(isForce('force please')).toBe(false);

    emitted.length = 0;
    expect(await handleUpdate(message({ text: 'force', reply_to_message: { message_id: thread.messageId } }))).toBe('forced');
    expect(emitted).toHaveLength(1);
    expect(emitted[0].payload).toMatchObject({ batchId: joined.id, force: true, fileCount: 1 });
    expect(telegram.sent.at(-1)!.text).toContain('завожу отдельную задачу');

    const forced = await telegramTaskNode.executor!.execute(context({}, emitted[0].payload)) as { msg: { payload: any }; output?: string };
    expect(forced.output ?? 'out').toBe('out');
    expect(forced.msg.payload.taskId).not.toBe(first.msg.payload.taskId);
    expect(forced.msg.payload.taskNumber).toBe(2);
    expect((await listTaskAttachments(forced.msg.payload.taskId)).map((file) => file.fileName)).toEqual(['rec.mp4']);
  });

  it('«force» on a «уже есть» note sent before the duplicate kind existed finds the batch by task and time', async () => {
    await AgentTelegramChat.create({ chatId: String(group.id), projectId, title: 'bg', chatType: 'supergroup', linkedBy: null, isActive: true, lastMessageAt: null });
    const task = await AgentTask.create({ projectId, externalId: 'local:n6', title: '№6 · видео', status: 'new', priority: 'normal', tags: ['telegram'] } as any);
    const batch = await AgentTelegramBatch.create({ chatId: String(group.id), projectId, status: 'closed', openedAt: new Date(Date.now() - 120_000), closesAt: new Date(), closedAt: new Date(Date.now() - 60_000), taskId: task.id, error: null,
      messages: [{ messageId: 55, date: new Date().toISOString(), from: 'Иван', text: '', media: { kind: 'video', fileId: 'old-file', fileUniqueId: 'u-old', fileName: 'rec.mp4', mimeType: 'video/mp4', size: 11 } }],
      files: [{ messageId: 55, kind: 'video', fileName: 'rec.mp4', mimeType: 'video/mp4', size: 11, sha256: 'x', storagePath: 'gone/55-rec.mp4' }] } as any);
    await AgentTelegramThread.create({ chatId: String(group.id), messageId: 777, taskId: task.id, kind: 'note', text: task.title, answeredAt: null });

    expect(await handleUpdate(message({ text: 'force', reply_to_message: { message_id: 777 } }))).toBe('forced');
    expect(emitted.at(-1)!.payload).toMatchObject({ batchId: batch.id, force: true, fileCount: 1 });
    expect((await AgentTelegramBatch.findByPk(batch.id))!.taskId).toBeNull();
  });

  it('send: takes one section of the agent answer', () => {
    const summary = '**Что не так:** x\n\n**Исправлю:**\n1. кнопку\n2. теги\n\nAGENTIZ_VERDICT: pass';
    expect(sectionOf(summary, 'Исправлю')).toBe('1. кнопку\n2. теги');
    expect(sectionOf(summary, 'Нет')).toBe('');
  });

  it('media: phrases cut at pauses carry their time and the frames shown while they were said', async () => {
    const video = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vid-')), 'talk.mp4');
    // Red then blue (a screen change), with sound at 0–6 s and 9–15 s and a pause between.
    execFileSync('ffmpeg', ['-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=8', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=7',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=15',
      '-filter_complex', "[0:v][1:v]concat=n=2:v=1[v];[2:a]volume=0:enable='between(t,6,9)'[a]",
      '-map', '[v]', '-map', '[a]', '-pix_fmt', 'yuv420p', video]);
    await AgentMediaSettings.create({ id: 'default', apiKey: 'sk-test-key-long-enough-0000', model: null, baseUrl: null, language: null, lastError: null });
    const task = await AgentTask.create({ projectId, externalId: 'local:talk', title: 'речь', description: '', status: 'new', priority: 'normal', tags: ['telegram'] } as any);
    await storeAttachment({ taskId: task.id, fileName: 'talk.mp4', mimeType: 'video/mp4', content: fs.readFileSync(video), uploadedById: null, uploadedByName: 'test' });

    await analyze({ msg: { payload: { taskId: task.id } }, logger: silentLogger });

    await task.reload();
    expect(task.description).toMatch(/\[00:00–00:06\] кнопка не нажимается \(кадры [\d, ]+\)/);
    expect(task.description).toMatch(/\[00:0[89]–00:15\] кнопка не нажимается \(кадры [\d, ]+\)/);
    expect(task.description).toContain('Расшифровка целиком');
    // The whole track once (the text), then each phrase (the timing).
    expect(telegram.fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/audio/transcriptions'))).toHaveLength(3);
  });

  it('media: a silent audio track is never sent to the speech model; the original is kept with keepOriginal', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vid-'));
    const video = path.join(work, 'screen.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x240:rate=10', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono',
      '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', video]);
    await AgentMediaSettings.create({ id: 'default', apiKey: 'sk-test-key-long-enough-0000', model: null, baseUrl: null, language: null, lastError: null });
    const task = await AgentTask.create({ projectId, externalId: 'local:t4', title: 'Запись экрана', status: 'new', priority: 'normal', tags: ['telegram'] } as any);
    await storeAttachment({ taskId: task.id, fileName: 'screen.mp4', mimeType: 'video/mp4', content: fs.readFileSync(video) });
    telegram.fetchMock.mockClear();

    const result = await analyze({ msg: { payload: { taskId: task.id } }, logger: silentLogger }, { keepOriginal: true });
    expect((result.payload as any).transcript).toBe('');
    expect(telegram.fetchMock.mock.calls.some(([url]) => String(url).endsWith('/audio/transcriptions'))).toBe(false);
    expect((await AgentTask.findByPk(task.id))!.description).toContain('это тишина');
    expect((await listTaskAttachments(task.id)).map((file) => file.fileName)).toContain('screen.mp4');
    fs.rmSync(work, { recursive: true, force: true });
  }, 60_000);

  it('media: a video without sound asks its sender in the chat — a reply to that message, with a mention', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vid-'));
    const video = path.join(work, 'screen.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x240:rate=10', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono',
      '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', video]);
    const task = await AgentTask.create({ projectId, externalId: 'local:t6', title: '№3 · Шторка', status: 'new', priority: 'normal', tags: ['telegram'] } as any);
    await storeAttachment({ taskId: task.id, fileName: 'screen.mp4', mimeType: 'video/mp4', content: fs.readFileSync(video) });
    await AgentTelegramBatch.create({ chatId: '-5589676203', projectId, status: 'closed', openedAt: new Date(), closesAt: new Date(), closedAt: new Date(), taskId: task.id, error: null,
      messages: [
        { messageId: 40, date: '2026-12-06T12:38:00.000Z', from: 'Пётр', fromUserId: 8, text: 'вот ещё', media: null },
        { messageId: 41, date: '2026-12-06T12:38:36.000Z', from: 'Иван Петров', fromUserId: 7, text: '', media: null },
      ],
      files: [{ messageId: 41, kind: 'video', fileName: 'screen.mp4', mimeType: 'video/mp4', size: 1 }] });

    const result = await analyze({ msg: { payload: { taskId: task.id } }, logger: silentLogger });
    expect((result.payload as any).askedAboutSound).toBe(true);
    const sent = telegram.sent.at(-1) as any;
    expect(sent.chat_id).toBe('-5589676203');
    expect(sent.reply_parameters.message_id).toBe(41);
    // No username: a text_mention over the sender's name, at the very start.
    expect(sent.text.startsWith('Иван Петров, в видео нет звука')).toBe(true);
    expect(sent.entities).toEqual([{ type: 'text_mention', offset: 0, length: 'Иван Петров'.length, user: { id: 7 } }]);
    expect(sent.text).toContain('Расскажите, пожалуйста, подробнее');
    const thread = await AgentTelegramThread.findOne({ where: { taskId: task.id } });
    expect(thread!.kind).toBe('question');
    expect(thread!.messageId).toBe(9000 + telegram.sent.length);
    expect((await AgentTask.findByPk(task.id))!.description).toContain('автору в Telegram задан вопрос');

    // A sender with a username is mentioned by it; askOnSilence:false asks nothing.
    await AgentTelegramBatch.update({ messages: [{ messageId: 41, date: '2026-12-06T12:38:36.000Z', from: 'Иван', fromUserId: 7, fromUsername: 'ivan', text: '', media: null }] }, { where: { taskId: task.id } });
    const { askAboutSilence } = await import('./lib/mediaNode');
    await askAboutSilence(task.id, ['screen.mp4'], silentLogger);
    expect((telegram.sent.at(-1) as any).text.startsWith('@ivan, в видео нет звука')).toBe(true);
    expect((telegram.sent.at(-1) as any).entities).toBeUndefined();
    fs.rmSync(work, { recursive: true, force: true });
  }, 60_000);

  it('media: the reference to a deleted original names the chat, and links a supergroup message', async () => {
    const task = await AgentTask.create({ projectId, externalId: 'local:t5', title: 'x', status: 'new', priority: 'normal', tags: [] } as any);
    await AgentTelegramChat.create({ chatId: '-1001234567890', projectId, title: 'bg', chatType: 'supergroup', linkedBy: null, isActive: true, lastMessageAt: null });
    await AgentTelegramBatch.create({ chatId: '-1001234567890', projectId, status: 'closed', openedAt: new Date(), closesAt: new Date(), closedAt: new Date(), taskId: task.id, error: null,
      messages: [{ messageId: 42, date: '2026-12-06T12:38:36.000Z', from: 'Иван', text: '', media: null }],
      files: [{ messageId: 42, kind: 'video', fileName: 'a.mp4', mimeType: null, size: 1 }] });
    const text = await originalReference(task.id, 'a.mp4');
    expect(text).toContain('чат «bg»');
    expect(text).toContain('https://t.me/c/1234567890/42');
    // A basic group has no message links.
    await AgentTelegramBatch.update({ chatId: '-5589676203' }, { where: { taskId: task.id } });
    expect(await originalReference(task.id, 'a.mp4')).not.toContain('https://');
  });

  it('numbers tasks per project in order, and a repeat call keeps the number', async () => {
    const make = async (taskId: string) => AgentTelegramBatch.create({ chatId: '-1', projectId, status: 'closed', openedAt: new Date(), closesAt: new Date(), closedAt: new Date(), taskId, error: null, messages: [], files: [] });
    const a = await make('t1'); const b = await make('t2');
    expect(await assignNumber(a)).toBe(1);
    expect(await assignNumber(b)).toBe(2);
    expect(await assignNumber(a)).toBe(1);
    const other = (await AgentProject.create({ slug: 'other', name: 'other', isActive: true } as any)).id;
    const c = await AgentTelegramBatch.create({ chatId: '-2', projectId: other, status: 'closed', openedAt: new Date(), closesAt: new Date(), closedAt: new Date(), taskId: 't3', error: null, messages: [], files: [] });
    expect(await assignNumber(c)).toBe(1);
  });
});
