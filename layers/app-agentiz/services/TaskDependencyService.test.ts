import { EventEmitter } from 'events';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nodeknit/app-adminizer', () => ({
  AdminizerField: (): PropertyDecorator => (_target: object, _key: string | symbol): void => {},
  AdminizerModel: (): ClassDecorator => (_target: Function): void => {},
}));
import { Sequelize } from 'sequelize-typescript';
import type { TriggerBindingContext, WorkflowEventBus } from '@nodeknit/app-workflow';
import * as agentizModels from '../models';
import { AgentProject } from '../models/AgentProject';
import { AgentTask } from '../models/AgentTask';
import { AgentTaskDependency } from '../models/AgentTaskDependency';
import { AgentApprovalRequest } from '../models/AgentApprovalRequest';
import { AgentWorkflowRun } from '../models/AgentWorkflowRun';
import { AgentTaskComment } from '../models/AgentTaskComment';
import {
  AGENTIZ_TASK_COMMENTED,
  AGENTIZ_TASK_CREATED,
  AGENTIZ_TASK_RELEASED,
  forgetWorkflowEvents,
  useWorkflowEvents,
} from '../lib/workflow/events';
import { countWorkRounds, taskEventTriggerNode } from '../lib/workflow/nodes';
import { detachedWorkSettled } from '../lib/detachedWork';
import { AgentTaskService } from './AgentTaskService';
import { judgeDependency, TaskDependencyService, wouldCycle } from './TaskDependencyService';

const ACTOR: { id: number | null; name: string } = { id: null, name: 'agent:director' };

describe('judgeDependency', () => {
  const task = (status: string, tags: string[] = []) => ({ title: 'Разбор ресторанов', status, tags });

  it('done: met on done, blocked on cancelled/ignored, waiting otherwise (failed included)', () => {
    expect(judgeDependency('done', task('done'), null)).toEqual({ state: 'met' });
    expect(judgeDependency('done', task('running'), null)).toEqual({ state: 'waiting' });
    expect(judgeDependency('done', task('failed'), null)).toEqual({ state: 'waiting' });
    expect(judgeDependency('done', task('cancelled'), null)).toMatchObject({ state: 'blocked' });
    expect(judgeDependency('done', task('ignored'), null)).toMatchObject({ state: 'blocked' });
    expect(judgeDependency('done', null, null)).toMatchObject({ state: 'blocked' });
  });

  it('settled: any closed status is met', () => {
    expect(judgeDependency('settled', task('cancelled'), null)).toEqual({ state: 'met' });
    expect(judgeDependency('settled', task('done'), null)).toEqual({ state: 'met' });
    expect(judgeDependency('settled', task('new'), null)).toEqual({ state: 'waiting' });
  });

  it('approved: on a request, only «да» is met; «нет» blocks', () => {
    const request = task('done', ['human:request']);
    expect(judgeDependency('approved', request, 'approved')).toEqual({ state: 'met' });
    expect(judgeDependency('approved', request, 'rejected')).toMatchObject({ state: 'blocked', reason: expect.stringContaining('«нет»') });
    expect(judgeDependency('approved', task('new', ['human:request']), 'pending')).toEqual({ state: 'waiting' });
    // An ordinary task: the same as done.
    expect(judgeDependency('approved', task('done'), null)).toEqual({ state: 'met' });
  });
});

describe('wouldCycle', () => {
  it('refuses self, direct and transitive cycles', () => {
    const edges = [{ taskId: 'b', dependsOnTaskId: 'a' }, { taskId: 'c', dependsOnTaskId: 'b' }];
    expect(wouldCycle(edges, 'a', 'a')).toBe(true);
    expect(wouldCycle(edges, 'a', 'b')).toBe(true);
    expect(wouldCycle(edges, 'a', 'c')).toBe(true);
    expect(wouldCycle(edges, 'c', 'a')).toBe(false);
    expect(wouldCycle(edges, 'd', 'c')).toBe(false);
  });
});

describe('TaskDependencyService', () => {
  let sequelize: Sequelize;
  let emitter: EventEmitter;
  let released: Array<Record<string, unknown>>;
  let created: Array<Record<string, unknown>>;
  let projectId: string;

  beforeAll(async () => {
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false, models: Object.values(agentizModels) as any[] });
  });
  afterAll(async () => {
    forgetWorkflowEvents();
    await sequelize.close();
  });

  beforeEach(async () => {
    await sequelize.sync({ force: true });
    emitter = new EventEmitter();
    released = [];
    created = [];
    emitter.on(AGENTIZ_TASK_RELEASED, (payload) => released.push(payload as Record<string, unknown>));
    emitter.on(AGENTIZ_TASK_CREATED, (payload) => created.push(payload as Record<string, unknown>));
    useWorkflowEvents({ emitter } as any);
    projectId = (await AgentProject.create({ name: 'P', slug: 'p', ownerId: 7 } as any)).id;
  });

  async function newTask(title: string, extra: Record<string, unknown> = {}) {
    return AgentTaskService.create({ projectId, title, tags: ['role:content'], createdBy: 'agent', ...extra }, ACTOR);
  }

  it('a task created with waitsFor waits, says so, and is released once when the awaited task is done', async () => {
    const analysis = await newTask('Разбор ресторанов');
    const demo = await newTask('Демо «Сад и уголь»', { waitsFor: [{ taskId: analysis.id, note: 'сначала анализ' }] });

    expect(await TaskDependencyService.isWaiting(String(demo.id))).toBe(true);
    // The created event is emitted after the commit — the edge already exists when it is heard.
    expect(created.map((item) => item.taskId)).toContain(demo.id);
    const waiting = await AgentTask.findByPk(String(demo.id));
    expect(waiting!.workflowStatus).toContain('Ждёт: «Разбор ресторанов»');

    const awaited = await AgentTask.findByPk(String(analysis.id));
    await awaited!.update({ status: 'done' });
    await vi.waitFor(() => expect(released).toHaveLength(1));
    expect(released[0]).toMatchObject({
      taskId: demo.id,
      waitedFor: [{ taskId: analysis.id, status: 'done', condition: 'done' }],
    });
    expect(await TaskDependencyService.isWaiting(String(demo.id))).toBe(false);
    const after = await AgentTask.findByPk(String(demo.id));
    expect(after!.workflowStatus).toContain('Дождалась');

    // A second check (the sweep) does not release it again.
    await TaskDependencyService.sweep();
    await TaskDependencyService.evaluateTask(String(demo.id));
    expect(released).toHaveLength(1);
  });

  it('waiting for something already done does not wait and does not emit released', async () => {
    const analysis = await newTask('Разбор');
    await AgentTask.update({ status: 'done' }, { where: { id: String(analysis.id) } });
    const demo = await newTask('Демо', { waitsFor: [String(analysis.id)] });
    expect(await TaskDependencyService.isWaiting(String(demo.id))).toBe(false);
    await TaskDependencyService.sweep();
    expect(released).toHaveLength(0);
  });

  it('waits for several: released only after the last', async () => {
    const a = await newTask('A');
    const b = await newTask('B');
    const c = await newTask('C', { waitsFor: [String(a.id), String(b.id)] });
    await (await AgentTask.findByPk(String(a.id)))!.update({ status: 'done' });
    await TaskDependencyService.sweep();
    expect(released).toHaveLength(0);
    expect((await AgentTask.findByPk(String(c.id)))!.workflowStatus).toContain('«B»');
    await (await AgentTask.findByPk(String(b.id)))!.update({ status: 'done' });
    await vi.waitFor(() => expect(released).toHaveLength(1));
  });

  it('bulk status writes are caught by the sweep', async () => {
    const a = await newTask('A');
    const b = await newTask('B', { waitsFor: [String(a.id)] });
    await AgentTask.update({ status: 'done' }, { where: { id: String(a.id) } });
    expect(await TaskDependencyService.sweep()).toBe(1);
    expect(released.map((item) => item.taskId)).toEqual([b.id]);
  });

  it('refuses cycles, self-dependency and tasks of another project', async () => {
    const a = await newTask('A');
    const b = await newTask('B', { waitsFor: [String(a.id)] });
    await expect(TaskDependencyService.add(String(a.id), [String(b.id)], ACTOR)).rejects.toMatchObject({ status: 409 });
    await expect(TaskDependencyService.add(String(a.id), [String(a.id)], ACTOR)).rejects.toMatchObject({ status: 409 });
    const other = await AgentProject.create({ name: 'Q', slug: 'q', ownerId: 7 } as any);
    const foreign = await AgentTaskService.create({ projectId: other.id, title: 'X' }, ACTOR);
    await expect(TaskDependencyService.add(String(a.id), [String(foreign.id)], ACTOR)).rejects.toMatchObject({ status: 404 });
    await expect(newTask('D', { waitsFor: [{ taskId: 'nope' }] })).rejects.toMatchObject({ status: 404 });
  });

  it('a cancelled awaited task blocks; reopened and done, it releases', async () => {
    const a = await newTask('Анализ');
    const b = await newTask('Демо', { waitsFor: [String(a.id)] });
    await (await AgentTask.findByPk(String(a.id)))!.update({ status: 'cancelled' });
    await vi.waitFor(async () => {
      expect((await AgentTask.findByPk(String(b.id)))!.workflowStatus).toContain('Заблокирована');
    });
    const overview = await TaskDependencyService.overview(projectId);
    expect(overview.waiting[0]).toMatchObject({ state: 'blocked' });
    expect(overview.bottlenecks[0]).toMatchObject({ holdsUp: 1 });
    await (await AgentTask.findByPk(String(a.id)))!.update({ status: 'done' });
    await vi.waitFor(() => expect(released).toHaveLength(1));
  });

  it('approved: «нет» of the board blocks the dependent task', async () => {
    const request = await AgentTaskService.create({ projectId, title: 'Разрешение «Толик Тур»', tags: ['human:request'] }, ACTOR);
    const approval = await AgentApprovalRequest.create({
      projectId, taskId: String(request.id), title: 'Разрешение', assigneeToken: 't', status: 'pending',
    } as any);
    const demo = await newTask('Демо турагентства', { waitsFor: [{ approvalId: approval.id, condition: 'approved' }] });
    await approval.update({ status: 'rejected' });
    await (await AgentTask.findByPk(String(request.id)))!.update({ status: 'done' });
    await vi.waitFor(async () => {
      expect((await AgentTask.findByPk(String(demo.id)))!.workflowStatus).toContain('«нет»');
    });
    expect(released).toHaveLength(0);
  });

  it('removing the last unmet dependency releases the task; edits are noted silently in the thread', async () => {
    const a = await newTask('A');
    const b = await newTask('B', { waitsFor: [String(a.id)] });
    await TaskDependencyService.remove(String(b.id), String(a.id), ACTOR);
    expect(released.map((item) => item.taskId)).toEqual([b.id]);
    const notes = await AgentTaskComment.findAll({ where: { taskId: String(b.id), authorKind: 'system' } });
    const dependencyNotes = notes.filter((note) => (note.meta as any)?.kind === 'task.dependencies');
    expect(dependencyNotes.length).toBeGreaterThanOrEqual(2);
    expect(dependencyNotes.every((note) => (note.meta as any).silent === true)).toBe(true);
  });

  it('adding an already-met dependency to a task that was not waiting does not start it', async () => {
    const a = await newTask('A');
    const b = await newTask('B');
    await AgentTask.update({ status: 'done' }, { where: { id: String(a.id) } });
    await TaskDependencyService.add(String(b.id), [String(a.id)], ACTOR);
    await TaskDependencyService.sweep();
    expect(released).toHaveLength(0);
  });

  describe('agentiz.task.trigger', () => {
    const fired: Array<{ event: string; payload: Record<string, unknown> }> = [];

    function bind(config: Record<string, unknown>, listenerKey: string) {
      const eventBus = {
        emit: (key: string, payload: unknown) => { emitter.emit(key, payload); },
        on: (key: string, listener: (payload: unknown) => void) => {
          const handler = (payload: unknown) => listener(payload);
          emitter.on(key, handler);
          return (): void => { emitter.off(key, handler); };
        },
      } as unknown as WorkflowEventBus;
      const ctx = {
        config, listenerKey, specId: 'w4', nodeId: listenerKey, eventBus,
        fire: async (msg: any) => { fired.push({ event: String(config.event), payload: msg.payload }); },
      } as unknown as TriggerBindingContext;
      taskEventTriggerNode.trigger!.bind(ctx);
    }

    beforeEach(() => {
      fired.length = 0;
      bind({ event: AGENTIZ_TASK_CREATED }, 'flow:w4:created');
      bind({ event: AGENTIZ_TASK_COMMENTED, authorKind: 'human, agent', maxRounds: 3 }, 'flow:w4:commented');
      bind({ event: AGENTIZ_TASK_RELEASED, maxRounds: 3 }, 'flow:w4:released');
    });

    it('a waiting task: created and comments are dropped, released starts it', async () => {
      const a = await newTask('Анализ');
      await detachedWorkSettled();
      fired.length = 0;
      const b = await newTask('Демо', { waitsFor: [String(a.id)] });
      await AgentTaskService.addComment(String(b.id), { authorKind: 'agent', authorName: 'director', body: 'уточнение', meta: {} } as any);
      await detachedWorkSettled();
      expect(fired.filter((item) => item.payload.taskId === b.id)).toEqual([]);

      await (await AgentTask.findByPk(String(a.id)))!.update({ status: 'done' });
      await vi.waitFor(() => expect(released).toHaveLength(1));
      await detachedWorkSettled();
      expect(fired.filter((item) => item.payload.taskId === b.id).map((item) => item.event)).toEqual([AGENTIZ_TASK_RELEASED]);
    });

    it('rounds count only flow runs that got past the filter', async () => {
      const task = await newTask('Ресторан');
      const run = (types: string[]) => AgentWorkflowRun.create({
        id: `wf-${Math.random()}`, specId: 'w4', providerId: 'p', status: 'succeeded', trigger: 'x', msg: {},
        taskId: String(task.id), projectId, nodeRuns: types.map((type, index) => ({ nodeId: `n${index}`, type, status: 'succeeded' })),
      } as any);
      await run(['agentiz.task.trigger', 'agentiz.task.match']);
      await run(['agentiz.task.trigger', 'agentiz.task.match']);
      await run(['agentiz.task.trigger', 'agentiz.task.match']);
      expect(await countWorkRounds(String(task.id), 'w4')).toBe(0);
      await run(['agentiz.task.trigger', 'agentiz.task.match', 'agentiz.task.status', 'agentiz.pipeline']);
      expect(await countWorkRounds(String(task.id), 'w4')).toBe(1);

      // Three filtered runs did not exhaust maxRounds=3: a remark still starts the flow.
      await detachedWorkSettled();
      fired.length = 0;
      await AgentTaskService.addComment(String(task.id), { authorKind: 'agent', authorName: 'director', body: 'правка', meta: {} } as any);
      await detachedWorkSettled();
      expect(fired.map((item) => item.event)).toEqual([AGENTIZ_TASK_COMMENTED]);
    });
  });

  it('AgentTaskDependency rows carry who drew the edge', async () => {
    const a = await newTask('A');
    const b = await newTask('B', { waitsFor: [{ taskId: String(a.id), condition: 'settled' }] });
    const edge = await AgentTaskDependency.findOne({ where: { taskId: String(b.id) } });
    expect(edge).toMatchObject({ createdByName: 'agent:director', condition: 'settled' });
  });
});
