/**
 * The whole path of one `agy` report, worker payload → this layer's provider → the capacity core,
 * against a real (in-memory) database. The unit tests next to the provider prove the dialect; this
 * one proves the two halves agree on it — that a window key the provider invents is a key a
 * `stopPolicy` can name, and that a subscription born from an `agy` report is a Google one.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nodeknit/app-adminizer', () => ({
  AdminizerField: (): PropertyDecorator => (_target: object, _key: string | symbol): void => {},
  AdminizerModel: (): ClassDecorator => (_target: Function): void => {},
  AbstractNotificationService: class {},
}));
import { Sequelize } from 'sequelize-typescript';
import * as agentizModels from '../../app-agentiz/models';
import { AgentHarnessSubscription } from '../../app-agentiz/models/AgentHarnessSubscription';
import { AgentWorker } from '../../app-agentiz/models/AgentWorker';
import { AgentWorkerHarness } from '../../app-agentiz/models/AgentWorkerHarness';
import { registerHarnessLimitProvider, unregisterHarnessLimitProvider } from '../../app-agentiz/lib/harnessLimits';
import { AgentCapacityService } from '../../app-agentiz/services/AgentCapacityService';
import { agyLimitProvider } from './agyLimitProvider';

/** The `command.data` block the worker's `collect_agy` sends, as `agy usage --json` printed it. */
const RAW = {
  groups: [{
    name: 'Gemini Models',
    buckets: [{
      id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly',
      remaining_fraction: 0.979200005531311, reset_time: '2026-12-20T05:42:15Z',
    }],
  }],
};

describe('an agy usage report through the capacity core', () => {
  let sequelize: Sequelize;
  let worker: AgentWorker;

  beforeAll(async () => {
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false, models: Object.values(agentizModels) as any[] });
  });

  beforeEach(async () => {
    await sequelize.sync({ force: true });
    AgentCapacityService.invalidateGateCache();
    registerHarnessLimitProvider(agyLimitProvider);
    worker = await AgentWorker.create({ name: 'worker-2', kind: 'external', status: 'active' } as any);
  });

  afterEach(() => unregisterHarnessLimitProvider(agyLimitProvider.id));
  afterAll(async () => sequelize.close());

  it('creates the binding and a Google subscription, and stores what is left as what is spent', async () => {
    const { subscription, sample } = await AgentCapacityService.applyReport({ workerId: worker.id, harnessKey: 'agy', raw: RAW });

    expect(subscription?.name).toBe('worker-2/agy');
    expect(subscription?.provider).toBe('google');
    expect(sample?.windows[0]).toMatchObject({ key: 'gemini-weekly', usedPercent: 2.08, meter: 'remaining' });
    expect(await AgentWorkerHarness.count({ where: { workerId: worker.id, harnessKey: 'agy' } })).toBe(1);
    // Numbers read through the CLI's own login are also the statement that the login works.
    expect((await AgentWorkerHarness.findOne({ where: { workerId: worker.id, harnessKey: 'agy' } }))?.authState).toBe('ok');
  });

  it('lets a stop policy written against the provider\'s own window key close the gate', async () => {
    const first = await AgentCapacityService.applyReport({ workerId: worker.id, harnessKey: 'agy', raw: RAW });
    await first.subscription!.update({ stopPolicy: { 'gemini-weekly': { pauseAtUsedPercent: 90 } } });

    // 2 % spent: nothing closes.
    await first.subscription!.reload();
    expect(first.subscription!.isExhausted()).toBe(false);

    // The same bucket at 5 % left (95 % spent) crosses the threshold the operator wrote.
    const spent = { groups: [{ ...RAW.groups[0], buckets: [{ ...RAW.groups[0].buckets[0], remaining_fraction: 0.05 }] }] };
    await AgentCapacityService.applyReport({ workerId: worker.id, harnessKey: 'agy', raw: spent });
    const after = await AgentHarnessSubscription.findByPk(first.subscription!.id);
    expect(after?.isExhausted()).toBe(true);
    // The gate that stops the claim is the one named by the subscription: only agy is held back.
    expect(await AgentCapacityService.gatedHarnessKeys(worker)).toEqual(['agy']);
  });

  it('rejects a report that carries no usage, as a signed-out CLI would produce', async () => {
    await expect(AgentCapacityService.applyReport({ workerId: worker.id, harnessKey: 'agy', raw: { groups: [] } }))
      .rejects.toThrow(/could not interpret/);
  });

  it('closes only this machine\'s gate for a dead login, never the account\'s', async () => {
    const sibling = await AgentWorker.create({ name: 'worker-3', kind: 'external', status: 'active' } as any);
    await AgentCapacityService.applyReport({ workerId: sibling.id, harnessKey: 'agy', raw: RAW });

    await AgentCapacityService.applyReport({
      workerId: worker.id, harnessKey: 'agy', auth: { state: 'expired', detail: 'agy is not signed in on this machine' },
    });

    expect(await AgentCapacityService.gatedHarnessKeys(worker)).toEqual(['agy']);
    expect(await AgentCapacityService.gatedHarnessKeys(sibling)).toEqual([]);
  });
});
