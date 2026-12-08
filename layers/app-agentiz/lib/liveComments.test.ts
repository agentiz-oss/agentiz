import { EventEmitter } from 'events';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nodeknit/app-adminizer', () => ({
  AdminizerField: (): PropertyDecorator => (_target: object, _key: string | symbol): void => {},
  AdminizerModel: (): ClassDecorator => (_target: Function): void => {},
}));
import { Sequelize } from 'sequelize-typescript';
import * as agentizModels from '../models';
import { AgentProject } from '../models/AgentProject';
import { AgentRun } from '../models/AgentRun';
import { AgentTask } from '../models/AgentTask';
import { AgentTaskComment } from '../models/AgentTaskComment';
import { AGENTIZ_TASK_COMMENTED, forgetWorkflowEvents, useWorkflowEvents } from './workflow/events';
import { markDeferred, markDelivered, pendingForRun, reemitDeferred } from './liveComments';

const STAGE = { order: 1, role: 'dev', agentRoleKey: 'dev', runtime: { mode: 'host' } };
const LIVE_SPEC = { stages: [STAGE], finalAction: { type: 'none' }, liveComments: true };
const PLAIN_SPEC = { stages: [STAGE], finalAction: { type: 'none' } };

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('мягкие правки: комментарии доходят до идущего запуска', () => {
  let sequelize: Sequelize;
  let emitter: EventEmitter;
  let events: Array<Record<string, unknown>>;
  let projectId: string;
  let task: AgentTask;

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
    events = [];
    emitter.on(AGENTIZ_TASK_COMMENTED, (payload) => events.push(payload as Record<string, unknown>));
    useWorkflowEvents({ emitter } as any);
    projectId = (await AgentProject.create({ name: 'P', slug: 'p', ownerId: 7 } as any)).id;
    task = await AgentTask.create({ projectId, externalId: 'local:1', title: 'Карточки', status: 'new', priority: 'normal' } as any);
  });

  async function comment(body: string, extra: Record<string, unknown> = {}) {
    await tick();
    return AgentTaskComment.create({ taskId: task.id, authorKind: 'human', authorName: 'board', body, origin: 'local', ...extra } as any);
  }

  async function run(spec: Record<string, unknown> = LIVE_SPEC) {
    await tick();
    return AgentRun.create({ taskId: task.id, projectId, status: 'running', trigger: 'manual', pipelineSnapshot: spec } as any);
  }

  it('отдаёт запуску только новые правки людей и агентов, без отчётов и служебных записей', async () => {
    const before = await comment('старое — уже в снимке');
    const live = await run();
    const snapshot = { conversation: { messages: [{ id: before.id }] } };
    const human = await comment('без бокалов вина');
    const agent = await comment('директор: и формат 4:5', { authorKind: 'agent', authorName: 'director' });
    await comment('отчёт запуска', { authorKind: 'agent', runId: live.id });
    await comment('служебное', { authorKind: 'system' });
    await comment('ответ на заявку', { meta: { silent: true } });

    const pending = await pendingForRun(live, snapshot);
    expect(pending.map((item) => item.id)).toEqual([human.id, agent.id]);
  });

  it('выключено, если процесс не включил liveComments', async () => {
    const plain = await run(PLAIN_SPEC);
    await comment('правка');
    expect(await pendingForRun(plain, {})).toEqual([]);
  });

  it('доставку помечает на комментарии и пишет системную заметку; повторно не отдаёт', async () => {
    const live = await run();
    const remark = await comment('без бокалов вина');
    const foreign = await comment('отчёт другого запуска', { authorKind: 'agent', runId: 'other' });

    const delivered = await markDelivered(live, {}, [remark.id, foreign.id, 'nope'], { stageExecutionId: 's1', role: 'designer' });
    expect(delivered.map((item) => item.id)).toEqual([remark.id]);

    await remark.reload();
    expect((remark.meta as any).liveDelivery).toMatchObject({ runId: live.id, role: 'designer', stageExecutionId: 's1' });
    const note = await AgentTaskComment.findOne({ where: { taskId: task.id, authorKind: 'system', runId: live.id } });
    expect(note?.body).toContain('доставлена в идущий запуск');
    expect((note?.meta as any).silent).toBe(true);

    expect(await pendingForRun(live, {})).toEqual([]);
  });

  it('отложенная правка, которую никто не взял, поднимается один раз после освобождения задачи', async () => {
    await run();
    const first = await comment('без бокалов');
    const second = await comment('и без бутылок');
    await markDeferred(first.id, 'flow-1');
    await markDeferred(second.id, 'flow-1');
    events.length = 0;

    expect(await reemitDeferred(task.id)).toBe(second.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ taskId: task.id, commentId: second.id, authorKind: 'human', runId: null, deferred: true });
    expect(String(events[0].body)).toContain('1. без бокалов');
    expect(String(events[0].body)).toContain('2. и без бутылок');

    // Флаг снят: второй раз ничего не поднимается.
    events.length = 0;
    expect(await reemitDeferred(task.id)).toBeNull();
    expect(events).toHaveLength(0);
  });

  it('не поднимает доставленную правку и правку, которую уже видел более поздний запуск', async () => {
    const live = await run();
    const delivered = await comment('доставлена вживую');
    await markDeferred(delivered.id, 'flow-1');
    await markDelivered(live, {}, [delivered.id], { role: 'dev' });

    const seen = await comment('успел попасть в следующий круг');
    await markDeferred(seen.id, 'flow-1');
    await run(); // следующий круг создан после правки — она в его замороженном треде

    events.length = 0;
    expect(await reemitDeferred(task.id)).toBeNull();
    expect(events).toHaveLength(0);
    await seen.reload();
    expect((seen.meta as any)?.deferredByFlow).toBeUndefined();
  });
});
