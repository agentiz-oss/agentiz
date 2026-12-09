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
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import express from 'express';
import { Sequelize } from 'sequelize-typescript';
import * as agentizModels from '../../models';
import { AgentActivity } from '../../models/AgentActivity';
import { AgentApprovalRequest } from '../../models/AgentApprovalRequest';
import { AgentProject } from '../../models/AgentProject';
import { AgentRole } from '../../models/AgentRole';
import { AgentRun } from '../../models/AgentRun';
import { AgentTask } from '../../models/AgentTask';
import { AgentTaskComment } from '../../models/AgentTaskComment';
import { ApprovalService, normalizeOptions } from '../../services/ApprovalService';
import { ActivityService } from '../../services/ActivityService';
import { approvalItem, inboxGroups } from '../inbox';
import { storeAttachment } from '../taskAttachments';
import { registerSpeechToText, unregisterSpeechToText } from '../speechToText';
import { dueDigests, sendMachineTaskDigests, DIGEST_WINDOW_MS } from '../notifications/machineTasks';
import { createAgentApiRouter } from './agentApiRouter';
import { issueRunToken } from './runToken';

process.env.AGENTIZ_AGENT_TOKEN_SECRET = 'test-secret';
process.env.AGENTIZ_ATTACHMENTS_DIR = mkdtempSync(join(tmpdir(), 'agentiz-requests-'));

const ADMIN = { id: 1, isAdministrator: true };

describe('requests to people', () => {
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

  beforeAll(async () => {
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false, models: Object.values(agentizModels) as any[] });
    const app = express();
    app.use('/agent', createAgentApiRouter());
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/agent`;
  });

  beforeEach(async () => {
    await sequelize.sync({ force: true });
    project = await AgentProject.create({ name: 'SMM', slug: 'smm', ownerId: 1 } as any);
    await AgentRole.create({ projectId: project.id, key: 'director', title: 'Директор', systemPrompt: 'x' } as any);
    const task = await AgentTask.create({ projectId: project.id, externalId: 'local:plan', title: 'Планёрка', status: 'running', priority: 'normal' } as any);
    run = await AgentRun.create({
      projectId: project.id, taskId: task.id, status: 'running', trigger: 'manual', currentStageIndex: 0,
      pipelineSnapshot: { stages: [{ order: 1, role: 'plan', agentRoleKey: 'director', runtime: { mode: 'host' } }], finalAction: { type: 'none' }, agentApi: true },
    } as any);
    token = issueRunToken(run.id)!.token;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await sequelize.close();
  });

  it('files a request: a task of its own, a structured approval, a group in the inbox', async () => {
    const created = await call('POST', '/requests', {
      category: 'Решения совета',
      question: 'Какой тариф пилота ставим в КП?',
      options: [{ key: 'a', label: '29 000 ₽', recommended: true }, { key: 'b', label: '49 000 ₽', hint: 'с НДС' }],
      answer: ['text', 'voice'],
    });
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ category: 'Решения совета', askedBy: 'Директор', status: 'open', answer: null });

    const task = await AgentTask.findByPk(created.json.taskId);
    expect(task?.createdBy).toBe('agent');
    expect(task?.tags).toEqual(['human:request', 'request:решения-совета']);
    expect(task?.workflowStatus).toBe('Ждёт ответа');

    const approval = (await AgentApprovalRequest.findByPk(created.json.id))!;
    const item = approvalItem(approval, { project, task });
    expect(item.group).toEqual({ key: 'approval:Решения совета', label: 'Решения совета' });
    expect(item.request).toMatchObject({ askedBy: 'Директор', answerKinds: ['text', 'voice'] });
    expect(item.request?.options.map((o) => o.key)).toEqual(['a', 'b']);
    expect(inboxGroups([item])).toEqual([{ key: 'approval:Решения совета', label: 'Решения совета', count: 1, blocking: 1 }]);
  });

  it('a short retelling travels beside the full question; without one the request reads as before', async () => {
    const long = 'Подробности. '.repeat(400);
    const created = await call('POST', '/requests', { category: 'Действия владельца', question: long, summary: 'Отменить лишний запуск?' });
    expect(created.status).toBe(201);
    expect(created.json.summary).toBe('Отменить лишний запуск?');
    const approval = (await AgentApprovalRequest.findByPk(created.json.id))!;
    const task = await AgentTask.findByPk(created.json.taskId);
    expect(task?.description).toContain('**Кратко:** Отменить лишний запуск?');
    expect(approvalItem(approval, { project, task }).request).toMatchObject({ summary: 'Отменить лишний запуск?', question: long.trim() });

    const plain = await call('POST', '/requests', { category: 'Действия владельца', question: 'Q?' });
    expect('summary' in plain.json).toBe(false);
    const plainItem = approvalItem((await AgentApprovalRequest.findByPk(plain.json.id))!, { project, task: null });
    expect(plainItem.request && 'summary' in plainItem.request).toBe(false);

    const tooLong = await call('POST', '/requests', { category: 'X', question: 'Q?', summary: 'x'.repeat(2001) });
    expect(tooLong.status).toBe(400);
    expect(tooLong.json.error).toContain('2000');
  });

  it('refuses a request without a question or a category', async () => {
    expect((await call('POST', '/requests', { category: 'X' })).status).toBe(400);
    expect((await call('POST', '/requests', { question: 'Q?' })).status).toBe(400);
  });

  it('an answer with an option, text and a voice note reaches the agent through the task', async () => {
    registerSpeechToText({ id: 'test', transcribe: async () => 'берём первый вариант' });
    try {
      const created = await call('POST', '/requests', {
        category: 'Решения совета', question: 'Тариф?', options: ['a|29 000 ₽*', 'b|49 000 ₽'], answer: ['voice'],
      });
      const voice = await storeAttachment({
        taskId: created.json.taskId, fileName: 'answer.ogg', mimeType: 'audio/ogg',
        content: Buffer.from('fake-ogg'), uploadedById: 1, uploadedByName: 'owner',
      });
      await ApprovalService.decide({
        approvalId: created.json.id, actor: ADMIN, decision: 'approved', option: 'b', comment: 'Только с НДС', attachmentIds: [voice.id],
      });

      const comments = await AgentTaskComment.findAll({ where: { taskId: created.json.taskId } });
      const answer = comments.find((c) => (c.meta as any)?.kind === 'request.answer')!;
      expect(answer.authorKind).toBe('human');
      // Silent: the comment trigger must not wake on it.
      expect((answer.meta as any).silent).toBe(true);
      expect(answer.body).toContain('**Ответ:** 49 000 ₽');
      expect(answer.body).toContain('🎤 берём первый вариант');

      const task = await AgentTask.findByPk(created.json.taskId);
      expect(task?.status).toBe('done');
      expect(task?.workflowStatus).toBe('Отвечено');

      const listed = await call('GET', '/requests?status=answered');
      expect(listed.json.items).toHaveLength(1);
      expect(listed.json.items[0].answer).toMatchObject({ decision: 'approved', option: 'b', optionLabel: '49 000 ₽' });
      expect(listed.json.items[0].answer.text).toContain('Только с НДС');
      expect(listed.json.items[0].answer.attachments[0].fileName).toBe('answer.ogg');
      expect((await call('GET', '/requests?status=open')).json.items).toHaveLength(0);
    } finally {
      unregisterSpeechToText('test');
    }
  });

  it('refuses an option that was not offered, and a rejection with no reason', async () => {
    const created = await call('POST', '/requests', { category: 'C', question: 'Q?', options: ['a|A', 'b|B'] });
    await expect(ApprovalService.decide({ approvalId: created.json.id, actor: ADMIN, decision: 'approved', option: 'z' }))
      .rejects.toThrow(/нет/);
    await expect(ApprovalService.decide({ approvalId: created.json.id, actor: ADMIN, decision: 'rejected' }))
      .rejects.toThrow(/Причина/);
  });

  it('an approve from a client that predates options takes the recommended one', async () => {
    const created = await call('POST', '/requests', { category: 'C', question: 'Q?', options: ['a|A', 'b|B*'] });
    const decided = await ApprovalService.decide({ approvalId: created.json.id, actor: ADMIN, decision: 'approved' });
    expect(decided.answerOption).toBe('b');
  });

  it('a plain approval (no structured fields) behaves exactly as before', async () => {
    const task = await AgentTask.create({ projectId: project.id, externalId: 'local:f', title: 'Фича', status: 'done', priority: 'normal' } as any);
    const { approval } = await ApprovalService.request({ projectId: project.id, taskId: task.id, title: 'Примите работу' });
    expect(approval.options).toBeNull();
    const item = approvalItem(approval, { project, task, workflowName: 'W5 Решение совета' });
    expect(item.request).toBeNull();
    expect(item.badge).toBe('решение');
    expect(item.group.label).toBe('W5 Решение совета');
    expect(item.actions.map((a) => a.key)).toEqual(['approve', 'reject']);

    await ApprovalService.decide({ approvalId: approval.id, actor: ADMIN, decision: 'approved' });
    const comments = await AgentTaskComment.findAll({ where: { taskId: task.id } });
    expect(comments.filter((c) => (c.meta as any)?.kind === 'request.answer')).toHaveLength(0);
    expect((await AgentTask.findByPk(task.id))?.status).toBe('done');
  });

  it('parses options from a node config string', () => {
    expect(normalizeOptions('yes|Да*, no|Нет')).toEqual([
      { key: 'yes', label: 'Да', recommended: true },
      { key: 'no', label: 'Нет' },
    ]);
    expect(normalizeOptions('')).toBeNull();
  });

  it('routine events of a machine-made task go to the feed and the hourly digest only', async () => {
    const agentTask = await AgentTask.create({ projectId: project.id, externalId: 'local:a', title: 'Субагент', status: 'done', priority: 'normal', createdBy: 'agent' } as any);
    const personTask = await AgentTask.create({ projectId: project.id, externalId: 'local:p', title: 'Мой', status: 'done', priority: 'normal' } as any);

    const quiet = await ActivityService.record({ type: 'run.succeeded', projectId: project.id, taskId: agentTask.id, title: 'готово', body: '' });
    const loud = await ActivityService.record({ type: 'run.succeeded', projectId: project.id, taskId: personTask.id, title: 'готово', body: '' });
    // A request to people is never routine, whoever made the task.
    const asked = await ActivityService.record({ type: 'approval.requested', projectId: project.id, taskId: agentTask.id, title: 'вопрос', body: '' });
    expect((quiet!.data as any)?.quiet).toBe(true);
    expect(loud!.data).toBeNull();
    expect(asked!.data).toBeNull();

    // Not due yet: the window counts from the first quiet event.
    expect(await sendMachineTaskDigests(new Date(Date.now() + 60_000))).toBe(0);
    const later = new Date(Date.now() + DIGEST_WINDOW_MS + 60_000);
    expect(await sendMachineTaskDigests(later)).toBe(1);
    const digest = await AgentActivity.findOne({ where: { type: 'digest.machine_tasks' } });
    expect(digest?.title).toBe('1 событие по задачам агентов');
    // The journal is the cursor: nothing new since, nothing sent.
    expect(await sendMachineTaskDigests(new Date(later.getTime() + DIGEST_WINDOW_MS))).toBe(0);
  });

  it('a digest sums per project and starts after the previous one', () => {
    const t0 = new Date('2026-12-07T10:00:00Z');
    const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
    const rows = [
      { projectId: 'p', type: 'run.succeeded', title: 'a', createdAt: at(0) },
      { projectId: 'p', type: 'run.failed', title: 'b', createdAt: at(10) },
      { projectId: 'q', type: 'run.succeeded', title: 'c', createdAt: at(50) },
    ];
    const due = dueDigests(rows as any, new Map(), at(61));
    expect(due.map((d) => d.projectId)).toEqual(['p']);
    expect(due[0].byType).toEqual({ 'run.succeeded': 1, 'run.failed': 1 });
    expect(due[0].failures).toEqual(['b']);
    expect(dueDigests(rows as any, new Map([['p', at(5)]]), at(61))).toEqual([]);
  });
});
