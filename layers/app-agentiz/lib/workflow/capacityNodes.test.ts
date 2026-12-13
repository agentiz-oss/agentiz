import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nodeknit/app-adminizer', () => ({
  AdminizerField: (): PropertyDecorator => (_target: object, _key: string | symbol): void => {},
  AdminizerModel: (): ClassDecorator => (_target: Function): void => {},
  AbstractNotificationService: class {},
}));
import { Sequelize } from 'sequelize-typescript';
import type { NodeContext, TriggerBindingContext } from '@nodeknit/app-workflow';
import * as agentizModels from '../../models';
import { AgentHarnessSubscription } from '../../models/AgentHarnessSubscription';
import { AgentProject } from '../../models/AgentProject';
import { AgentRun } from '../../models/AgentRun';
import { AgentTask } from '../../models/AgentTask';
import { AgentWorkflowMark } from '../../models/AgentWorkflowMark';
import { capacityCheckNode, capacityWindowTick, cooldownNode, projectIdleNode } from './capacityNodes';
import { detachedWorkSettled } from '../detachedWork';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const run = async (node: any, config: Record<string, unknown>, payload: Record<string, unknown> = {}) =>
  (await node.executor.execute({
    msg: { payload }, config, specId: 's', runId: 'r', nodeId: 'n', logger,
    store: { get: async () => undefined, set: async () => {} }, emit: () => {},
    host: { checkPermission: async () => true, resolveSecret: async () => undefined, notify: async () => {}, now: () => new Date() },
  } as NodeContext)) as { msg: { payload: Record<string, any> }; output?: string };

const iso = (minutesFromNow: number) => new Date(Date.now() + minutesFromNow * 60_000).toISOString();

describe('capacity nodes', () => {
  let sequelize: Sequelize;
  let projectId: string;
  let seq = 0;

  beforeAll(async () => {
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false, models: Object.values(agentizModels) as any[] });
  });
  afterAll(async () => sequelize.close());
  beforeEach(async () => {
    await sequelize.sync({ force: true });
    projectId = (await AgentProject.create({ slug: 'smm', name: 'smm', isActive: true } as any)).id;
  });

  const subscription = (name: string, windows: unknown[], extra: Record<string, unknown> = {}) =>
    AgentHarnessSubscription.create({ name, provider: name.endsWith('codex') ? 'openai' : 'anthropic', windows, ...extra } as any);
  const task = (tags: string[], extra: Record<string, unknown> = {}) => {
    seq += 1;
    return AgentTask.create({ projectId, externalId: `l-${seq}`, title: `T${seq}`, status: 'new', priority: 'normal', externalStatus: 'open', tags, ...extra } as any);
  };

  describe('agentiz.capacity.check', () => {
    const cfg = { subscription: 'worker-2/claude', window: 'short', lessThan: 75 };
    it('room below the threshold, full at or above it', async () => {
      await subscription('worker-2/claude', [{ key: '5h', usedPercent: 53, resetsAt: iso(120), observedAt: iso(-1) }]);
      expect((await run(capacityCheckNode, cfg)).output).toBe('room');
      expect((await run(capacityCheckNode, { ...cfg, lessThan: 53 })).output).toBe('full');
    });
    it('a window that has already reset counts as empty, even with an old reading', async () => {
      await subscription('worker-2/claude', [{ key: '5h', usedPercent: 99, resetsAt: iso(-5), observedAt: iso(-90) }]);
      const answer = await run(capacityCheckNode, cfg);
      expect(answer.output).toBe('room');
      expect(answer.msg.payload.capacity.usedPercent).toBe(0);
    });
    it('a stale reading, a missing window and a missing subscription are unknown, never a guess', async () => {
      await subscription('worker-2/claude', [{ key: '5h', usedPercent: 10, resetsAt: iso(120), observedAt: iso(-40) }]);
      expect((await run(capacityCheckNode, cfg)).output).toBe('unknown');
      expect((await run(capacityCheckNode, { ...cfg, maxAgeMinutes: 0 })).output).toBe('room');
      expect((await run(capacityCheckNode, { ...cfg, window: 'weekly' })).output).toBe('unknown');
      expect((await run(capacityCheckNode, { ...cfg, subscription: 'worker-2/' })).output).toBe('unknown');
    });
    it('reads the weekly window of Codex under its own keys', async () => {
      await subscription('worker-2/codex', [
        { key: 'codex:primary', usedPercent: 7, resetsAt: iso(100), observedAt: iso(-1) },
        { key: 'codex:secondary', usedPercent: 90, resetsAt: iso(5000), observedAt: iso(-1) },
      ]);
      expect((await run(capacityCheckNode, { subscription: 'worker-2/codex', window: 'weekly', lessThan: 85 })).output).toBe('full');
      expect((await run(capacityCheckNode, { subscription: 'worker-2/codex', lessThan: 60 })).output).toBe('room');
    });
  });

  describe('agentiz.project.idle', () => {
    it('idle when nothing open carries a work tag, busy when something does', async () => {
      await task(['journal']);
      expect((await run(projectIdleNode, { projectId })).output).toBe('idle');
      const work = await task(['role:ads']);
      const busy = await run(projectIdleNode, { projectId });
      expect(busy.output).toBe('busy');
      expect(busy.msg.payload.idle.busyBy).toMatch(/T2/);
      await work.update({ status: 'done' });
      expect((await run(projectIdleNode, { projectId })).output).toBe('idle');
    });
    it('a task on hold does not count as work', async () => {
      await task(['role:ads', 'hold']);
      expect((await run(projectIdleNode, { projectId })).output).toBe('idle');
    });
    it('a run in flight is work even without an open task', async () => {
      const t = await task(['journal']);
      await AgentRun.create({ projectId, taskId: t.id, status: 'running', trigger: 'manual', currentStageIndex: 0, pipelineSnapshot: { stages: [] } } as any);
      expect((await run(projectIdleNode, { projectId })).output).toBe('busy');
    });
    it('needs a project', async () => {
      await expect(run(projectIdleNode, {})).rejects.toThrow(/проект/);
    });
  });

  describe('agentiz.cooldown', () => {
    const cfg = () => ({ projectId, tag: 'director-daily', minutes: 20, emptyTag: 'director-idle', emptyMinutes: 120 });
    const at = async (tags: string[], minutesAgo: number) => {
      const t = await task(tags);
      await AgentTask.update({ createdAt: new Date(Date.now() - minutesAgo * 60_000) } as any, { where: { id: t.id }, silent: true } as any);
      return t;
    };
    it('goes when there has never been one, waits inside the pause, goes after it', async () => {
      expect((await run(cooldownNode, cfg())).output).toBe('go');
      await at(['director-daily'], 5);
      const wait = await run(cooldownNode, cfg());
      expect(wait.output).toBe('wait');
      expect(wait.msg.payload.cooldown.waitMinutes).toBeGreaterThan(10);
      await sequelize.query('delete from agentiz_tasks');
      await at(['director-daily'], 25);
      expect((await run(cooldownNode, cfg())).output).toBe('go');
    });
    it('after an idle standup that produced no work the pause is the long one; with work it is the short one', async () => {
      await at(['director-daily', 'director-idle'], 30);
      expect((await run(cooldownNode, cfg())).output).toBe('wait');
      await at(['role:ads'], 10);
      expect((await run(cooldownNode, cfg())).output).toBe('go');
    });
  });

  describe('agentiz.capacity.window (trigger)', () => {
    const fired: Array<Record<string, any>> = [];
    const binding = (config: Record<string, unknown>): TriggerBindingContext => ({
      listenerKey: 'flow:spec-1:node-1', specId: 'spec-1', nodeId: 'node-1', config,
      eventBus: {} as any,
      host: { now: () => new Date() } as any,
      fire: async (msg) => { fired.push(msg.payload as Record<string, any>); },
    });
    beforeEach(() => { fired.length = 0; });
    // window of 300 minutes that closes in 150 minutes → it opened 150 minutes ago: the middle is now.
    const midWindow = () => [{ key: '5h', usedPercent: 40, resetsAt: iso(150), observedAt: iso(-1) }];

    it('fires a due point once, and not again on the next tick or after a restart', async () => {
      await subscription('worker-2/claude', midWindow(), { keepWindowsOpen: true });
      const ctx = binding({ subscription: 'worker-2/claude' });
      expect(await capacityWindowTick(ctx)).toBe(1);
      await detachedWorkSettled();
      expect(fired).toHaveLength(1);
      expect(fired[0]).toMatchObject({ point: 'mid', harness: 'claude', window: '5h', subscription: 'worker-2/claude' });
      expect(await capacityWindowTick(ctx)).toBe(0);
      // a "restart": a new binding object, same database
      expect(await capacityWindowTick(binding({ subscription: 'worker-2/claude' }))).toBe(0);
      expect(await AgentWorkflowMark.count()).toBe(1);
    });
    it('treats a resetsAt that drifted a minute between reports as the same point', async () => {
      const [window] = midWindow();
      const row = await subscription('worker-2/claude', [window], { keepWindowsOpen: true });
      const ctx = binding({ subscription: 'worker-2/claude' });
      await capacityWindowTick(ctx);
      await row.update({ windows: [{ ...window, resetsAt: new Date(new Date(window.resetsAt).getTime() + 60_000).toISOString() }] });
      expect(await capacityWindowTick(ctx)).toBe(0);
    });
    it('does not fire before a point and does not catch up after the allowance', async () => {
      await subscription('worker-2/claude', [{ key: '5h', usedPercent: 40, resetsAt: iso(200), observedAt: iso(-1) }], { keepWindowsOpen: true });
      expect(await capacityWindowTick(binding({ subscription: 'worker-2/claude' }))).toBe(0); // 100 min in: between start and mid
      await AgentHarnessSubscription.update({ windows: [{ key: '5h', usedPercent: 40, resetsAt: iso(100), observedAt: iso(-1) }] }, { where: { name: 'worker-2/claude' } });
      expect(await capacityWindowTick(binding({ subscription: 'worker-2/claude' }))).toBe(0); // 200 min in: mid was 50 min ago
    });
    it('a Codex window that closed with nothing to reopen it is a reason to start (auto), but not for Claude', async () => {
      await subscription('worker-2/codex', [{ key: 'codex:primary', usedPercent: 3, resetsAt: iso(-20), observedAt: iso(-1) }], { keepWindowsOpen: false });
      await subscription('worker-2/claude', [{ key: '5h', usedPercent: 3, resetsAt: iso(-20), observedAt: iso(-1) }], { keepWindowsOpen: true });
      expect(await capacityWindowTick(binding({ subscription: 'worker-2/claude' }))).toBe(0);
      expect(await capacityWindowTick(binding({ subscription: 'worker-2/codex' }))).toBe(1);
      await detachedWorkSettled();
      expect(fired[0]).toMatchObject({ point: 'reopen', harness: 'codex', window: 'codex:primary' });
      expect(await capacityWindowTick(binding({ subscription: 'worker-2/codex' }))).toBe(0);
    });
    it('an unknown subscription (an empty variable) fires nothing and does not throw', async () => {
      expect(await capacityWindowTick(binding({ subscription: 'worker-2/' }))).toBe(0);
      expect(await capacityWindowTick(binding({ subscription: 'worker-2/nope' }))).toBe(0);
    });
    it('two subscriptions do not share points: switching the harness is not "already fired"', async () => {
      await subscription('worker-2/claude', midWindow(), { keepWindowsOpen: true });
      await subscription('worker-2/codex', [{ key: 'codex:primary', usedPercent: 3, resetsAt: iso(150), observedAt: iso(-1) }]);
      expect(await capacityWindowTick(binding({ subscription: 'worker-2/claude' }))).toBe(1);
      expect(await capacityWindowTick(binding({ subscription: 'worker-2/codex' }))).toBe(1);
    });
  });
});
