/**
 * The harness choice as it reaches a run's snapshot — and the regression guard for it
 * (AGENTS.md, "Extending a pipeline spec/snapshot/prompt"): a project, role and spec written before
 * `harnessPolicy`, `config.harnesses` and `stages[].harness` existed must produce the same snapshot
 * they always did. The pure decision is covered by `lib/harnessPolicy.test.ts`; this file is about
 * what the database half feeds it and what comes out the other end.
 */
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
vi.mock('@nodeknit/app-workflow', () => ({
  getWorkflowEngine: () => ({ completeExternal: vi.fn() }),
  WorkflowAdminApi: class {},
}));
import { Sequelize } from 'sequelize-typescript';
import * as agentizModels from '../models';
import { AgentHarnessSubscription } from '../models/AgentHarnessSubscription';
import { AgentProject } from '../models/AgentProject';
import { AgentRole } from '../models/AgentRole';
import { AgentRun } from '../models/AgentRun';
import { AgentTask } from '../models/AgentTask';
import { AgentWorker } from '../models/AgentWorker';
import { AgentWorkerHarness } from '../models/AgentWorkerHarness';
import { AgentWorkflowVariable } from '../models/AgentWorkflowVariable';
import { AgentWorkerJobBuilder } from './AgentPipelineService';
import { AgentCapacityService } from './AgentCapacityService';
import { HarnessPolicyService } from './HarnessPolicyService';

const CLAUDE = ['npx', '-y', '@agentclientprotocol/claude-agent-acp'];
const CODEX = ['npx', '-y', '@agentclientprotocol/codex-acp'];

const spec = (stages: Array<Record<string, unknown>>) => ({
  stages: stages.map((stage, index) => ({ order: index + 1, role: 'do', onFail: 'stop', runtime: { mode: 'host' }, ...stage })),
  finalAction: { type: 'none' },
});

describe('harness choice in the run snapshot', () => {
  let sequelize: Sequelize;
  let project: AgentProject;
  let task: AgentTask;
  let worker: AgentWorker;

  beforeAll(async () => {
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false, models: Object.values(agentizModels) as any[] });
  });

  beforeEach(async () => {
    await sequelize.sync({ force: true });
    AgentCapacityService.invalidateGateCache();
    project = await AgentProject.create({ name: 'Test', slug: 'test', ownerId: 1 } as any);
    task = await AgentTask.create({ projectId: project.id, externalId: 'local:1', title: 'Fix', status: 'running', priority: 'normal', tags: [] } as any);
    worker = await AgentWorker.create({ name: 'w', kind: 'external', status: 'active' } as any);
    // A legacy role: one harness, no variants, a model of that harness.
    await AgentRole.create({
      projectId: project.id, key: 'writer', title: 'Writer', systemPrompt: 'You write.', model: 'claude-sonnet-5-5',
      config: { executor: 'openhands-acp', acpCommand: CLAUDE },
    } as any);
    // A role that can also run on Codex.
    await AgentRole.create({
      projectId: project.id, key: 'dual', title: 'Dual', systemPrompt: 'You write too.', model: 'claude-opus-5-5',
      config: { executor: 'openhands-acp', acpCommand: CLAUDE, harnesses: { codex: { acpCommand: CODEX, model: 'gpt-5.5', reasoningLevel: 'high' } } },
    } as any);
  });

  afterAll(async () => sequelize.close());

  async function snapshotOf(pipeline: ReturnType<typeof spec>, over: Record<string, unknown> = {}): Promise<any> {
    const run = await AgentRun.create({
      projectId: project.id, taskId: task.id, status: 'pending', trigger: 'manual', currentStageIndex: 0,
      pipelineSnapshot: pipeline, ...over,
    } as any);
    return AgentWorkerJobBuilder.buildSnapshot(run);
  }

  async function bind(harnessKey: string, over: Record<string, unknown> = {}, sub: Record<string, unknown> | null = {}): Promise<void> {
    const subscription = sub ? await AgentHarnessSubscription.create({ name: `${harnessKey}-sub`, provider: harnessKey === 'claude' ? 'anthropic' : 'openai', ...sub } as any) : null;
    await AgentWorkerHarness.create({ workerId: worker.id, harnessKey, subscriptionId: subscription?.id ?? null, ...over } as any);
    AgentCapacityService.invalidateGateCache();
  }

  describe('backward compatibility', () => {
    it('a legacy role and spec give exactly the role\'s command, model and config — and a quiet decision', async () => {
      const snapshot = await snapshotOf(spec([{ agentRoleKey: 'writer' }]));
      const stage = snapshot.stages[0];
      expect(stage.agent.config).toEqual({ executor: 'openhands-acp', acpCommand: CLAUDE });
      expect(stage.agent.model).toBe('claude-sonnet-5-5');
      expect(stage.agent.reasoningLevel).toBeNull();
      expect(stage.harness).toMatchObject({ key: 'claude', source: 'role', supported: ['claude'] });
      expect(snapshot.harnessKeys).toEqual(['claude']);
    });

    it('declared variants change nothing while no policy, tag, stage or launch asks for them; the menu stays on the server', async () => {
      const snapshot = await snapshotOf(spec([{ agentRoleKey: 'dual' }]));
      const stage = snapshot.stages[0];
      expect(stage.agent.config).toEqual({ executor: 'openhands-acp', acpCommand: CLAUDE });
      expect(stage.agent.config.harnesses).toBeUndefined();
      expect(stage.agent.model).toBe('claude-opus-5-5');
      expect(stage.harness).toMatchObject({ key: 'claude', source: 'role', supported: ['claude', 'codex'] });
    });

    it('a stage model still applies under the role\'s own harness', async () => {
      const snapshot = await snapshotOf(spec([{ agentRoleKey: 'dual', model: 'claude-haiku-5-5' }]));
      expect(snapshot.stages[0].agent.model).toBe('claude-haiku-5-5');
    });
  });

  describe('explicit selectors', () => {
    it('a launch parameter switches the stage to the variant: its command, its model, its reasoning level', async () => {
      const snapshot = await snapshotOf(spec([{ agentRoleKey: 'dual' }]), { executorOverride: { harness: 'codex' } });
      const stage = snapshot.stages[0];
      expect(stage.agent.config).toEqual({ executor: 'openhands-acp', acpCommand: CODEX });
      expect(stage.agent.model).toBe('gpt-5.5');
      expect(stage.agent.reasoningLevel).toBe('high');
      expect(stage.harness.source).toBe('run');
      expect(snapshot.harnessKeys).toEqual(['codex']);
    });

    it('a stage or role model of the old harness is never carried over to the new one', async () => {
      const snapshot = await snapshotOf(spec([{ agentRoleKey: 'dual', model: 'claude-haiku-5-5' }]), { executorOverride: { harness: 'codex' } });
      expect(snapshot.stages[0].agent.model).toBe('gpt-5.5');
      await AgentRole.update({ config: { executor: 'openhands-acp', acpCommand: CLAUDE, harnesses: { codex: { acpCommand: CODEX } } } }, { where: { key: 'dual' } });
      const bare = await snapshotOf(spec([{ agentRoleKey: 'dual', model: 'claude-haiku-5-5' }]), { executorOverride: { harness: 'codex' } });
      expect(bare.stages[0].agent.model).toBeNull();
    });

    it('a launch-time model still wins, as before', async () => {
      const snapshot = await snapshotOf(spec([{ agentRoleKey: 'dual' }]), { executorOverride: { harness: 'codex', model: 'gpt-5.4-mini', reasoningLevel: 'low' } });
      expect(snapshot.stages[0].agent.model).toBe('gpt-5.4-mini');
      expect(snapshot.stages[0].agent.reasoningLevel).toBe('low');
    });

    it('the task\'s engine: tag and the stage\'s harness select too, in that order', async () => {
      await task.update({ tags: ['role:dual', 'engine:codex'] });
      const tagged = await snapshotOf(spec([{ agentRoleKey: 'dual', harness: 'claude' }]));
      expect(tagged.stages[0].harness).toMatchObject({ key: 'codex', source: 'tag' });
      await task.update({ tags: [] });
      const pinned = await snapshotOf(spec([{ agentRoleKey: 'dual', harness: 'codex' }]));
      expect(pinned.stages[0].harness).toMatchObject({ key: 'codex', source: 'stage' });
    });

    it('asking for a harness the role cannot run fails the snapshot with the reason, instead of running something else', async () => {
      await expect(snapshotOf(spec([{ agentRoleKey: 'writer' }]), { executorOverride: { harness: 'codex' } })).rejects.toThrow(/умеет: claude/);
    });
  });

  describe('the project policy', () => {
    it('is ignored while disabled and applied once enabled', async () => {
      await project.update({ harnessPolicy: { enabled: false, default: 'codex' } });
      expect((await snapshotOf(spec([{ agentRoleKey: 'dual' }]))).stages[0].harness.key).toBe('claude');
      await project.update({ harnessPolicy: { enabled: true, default: 'codex' } });
      const snapshot = await snapshotOf(spec([{ agentRoleKey: 'dual' }]));
      expect(snapshot.stages[0].harness).toMatchObject({ key: 'codex', source: 'policy' });
      expect(snapshot.stages[0].agent.config.acpCommand).toEqual(CODEX);
    });

    it('leaves a role that supports only one harness on it', async () => {
      await project.update({ harnessPolicy: { enabled: true, default: 'codex' } });
      const snapshot = await snapshotOf(spec([{ agentRoleKey: 'writer' }]));
      expect(snapshot.stages[0].harness).toMatchObject({ key: 'claude', source: 'role' });
    });

    it('moves work to the other harness while one is switched off — the gate the claim would apply', async () => {
      await bind('claude', { enabled: false });
      await bind('codex');
      await project.update({ harnessPolicy: { enabled: true, default: { prefer: ['claude', 'codex'] } } });
      const snapshot = await snapshotOf(spec([{ agentRoleKey: 'dual' }]));
      expect(snapshot.stages[0].harness.key).toBe('codex');
      expect(snapshot.stages[0].harness.reason).toMatch(/claude сейчас недоступен/);
    });

    it('keeps the preferred harness below its cap and leaves it above, from the subscription\'s reported windows', async () => {
      const future = new Date(Date.now() + 3 * 3600_000).toISOString();
      await bind('claude', {}, { windows: [{ key: '5h', usedPercent: 40, resetsAt: future }] });
      await bind('codex', {}, { windows: [{ key: 'codex:primary', usedPercent: 2, resetsAt: future }] });
      await project.update({ harnessPolicy: { enabled: true, default: { prefer: ['claude', 'codex'] }, limits: { claude: { '5h': 75 } } } });
      expect((await snapshotOf(spec([{ agentRoleKey: 'dual' }]))).stages[0].harness.key).toBe('claude');

      await AgentHarnessSubscription.update({ windows: [{ key: '5h', usedPercent: 80, resetsAt: future }] }, { where: { name: 'claude-sub' } });
      expect((await snapshotOf(spec([{ agentRoleKey: 'dual' }]))).stages[0].harness.key).toBe('codex');
    });

    it('counts a window that has already reset as empty — telemetry lags the reset', async () => {
      const past = new Date(Date.now() - 60_000).toISOString();
      await bind('claude', {}, { windows: [{ key: '5h', usedPercent: 99, resetsAt: past }] });
      await bind('codex');
      await project.update({ harnessPolicy: { enabled: true, default: { prefer: ['claude', 'codex'] }, limits: { claude: { '5h': 75 } } } });
      expect((await snapshotOf(spec([{ agentRoleKey: 'dual' }]))).stages[0].harness.key).toBe('claude');
    });

    it('puts a reviewer on the other harness than the author, and marks the job mixed', async () => {
      await project.update({ harnessPolicy: { enabled: true, rules: [{ when: { verdict: true }, use: { prefer: ['claude', 'codex'], differFromPrevious: true } }], default: 'codex' } });
      const snapshot = await snapshotOf(spec([
        { agentRoleKey: 'dual' },
        { agentRoleKey: 'dual', role: 'review', verdict: true },
      ]));
      expect(snapshot.stages.map((stage: any) => stage.harness.key)).toEqual(['codex', 'claude']);
      expect([...snapshot.harnessKeys].sort()).toEqual(['claude', 'codex']);
    });

    it('a stage pinned in the spec beats the policy', async () => {
      await project.update({ harnessPolicy: { enabled: true, default: 'codex' } });
      const snapshot = await snapshotOf(spec([{ agentRoleKey: 'dual', harness: 'claude' }]));
      expect(snapshot.stages[0].harness).toMatchObject({ key: 'claude', source: 'stage' });
    });

    it('"auto" without an enabled policy runs the role on its own harness', async () => {
      const snapshot = await snapshotOf(spec([{ agentRoleKey: 'dual', harness: 'auto' }]));
      expect(snapshot.stages[0].harness).toMatchObject({ key: 'claude', source: 'role' });
    });

    it('a stored policy that no longer validates is ignored, not fatal (a row edited around the write paths)', async () => {
      await AgentProject.update({ harnessPolicy: { enabled: true, ruless: [] } as any }, { where: { id: project.id }, hooks: false });
      const snapshot = await snapshotOf(spec([{ agentRoleKey: 'dual' }]));
      expect(snapshot.stages[0].harness.key).toBe('claude');
      expect((await HarnessPolicyService.policyFor(project.id)).problem).toMatch(/unknown field/);
    });
  });

  describe('the manual switch (use.variable)', () => {
    const setEngine = async (value: unknown) => {
      const existing = await AgentWorkflowVariable.findOne({ where: { projectId: project.id, key: 'engine' } });
      if (existing) await existing.update({ value });
      else await AgentWorkflowVariable.create({ projectId: project.id, key: 'engine', type: 'text', value, label: 'Харнесс' } as any);
    };
    const policy = { enabled: true, rules: [{ when: { roles: ['writer'] }, use: 'claude', note: 'остаётся' }], default: { variable: 'engine' } };

    it('one value turns every role that is not pinned, and the next run follows the next value', async () => {
      await project.update({ harnessPolicy: policy });
      await setEngine('codex');
      const first = await snapshotOf(spec([{ agentRoleKey: 'dual' }, { agentRoleKey: 'writer' }]));
      expect(first.stages.map((stage: any) => stage.harness.key)).toEqual(['codex', 'claude']);
      expect(first.stages[0].agent.config.acpCommand).toEqual(CODEX);
      expect(first.stages[0].agent.model).toBe('gpt-5.5');
      expect(first.stages[0].harness.reason).toMatch(/переменная «engine» = codex/);

      await setEngine('claude');
      const second = await snapshotOf(spec([{ agentRoleKey: 'dual' }]));
      expect(second.stages[0].harness.key).toBe('claude');
      expect(second.stages[0].agent.model).toBe('claude-opus-5-5');
    });

    it('an unset variable changes nothing for anyone', async () => {
      await project.update({ harnessPolicy: policy });
      const snapshot = await snapshotOf(spec([{ agentRoleKey: 'dual' }]));
      expect(snapshot.stages[0].harness).toMatchObject({ key: 'claude', source: 'role' });
      expect(snapshot.stages[0].harness.reason).toMatch(/не найдена/);
    });

    it('is read only when the policy points at a variable, and an action variable is never a value', async () => {
      await project.update({ harnessPolicy: { enabled: true, default: 'codex' } });
      expect((await HarnessPolicyService.plan({ projectId: project.id, taskTags: [], stages: spec([{ agentRoleKey: 'dual' }]).stages as any, workerId: null, override: null })).variables).toEqual({});
      await AgentWorkflowVariable.create({ projectId: project.id, key: 'engine', type: 'action', value: null, label: 'x' } as any);
      await project.update({ harnessPolicy: policy });
      const plan = await HarnessPolicyService.plan({ projectId: project.id, taskTags: [], stages: spec([{ agentRoleKey: 'dual' }]).stages as any, workerId: null, override: null });
      expect(plan.variables).toEqual({});
    });
  });

  describe('save-time validation', () => {
    it('refuses a policy that would choose nothing, through the model hook every write path passes', async () => {
      await expect(project.update({ harnessPolicy: { enabled: true, rules: [{ use: { prefr: ['codex'] } }] } as any })).rejects.toThrow(/unknown field/);
    });

    it('accepts the string form generic JSON editors send', async () => {
      await project.update({ harnessPolicy: JSON.stringify({ enabled: true, default: 'codex' }) as any });
      expect((await project.reload()).harnessPolicy).toEqual({ enabled: true, default: 'codex' });
    });

    it('refuses a role variant whose command is another harness\'s', async () => {
      await expect(AgentRole.update({ config: { acpCommand: CLAUDE, harnesses: { codex: { acpCommand: CLAUDE } } } }, { where: { key: 'writer' }, individualHooks: true }))
        .rejects.toThrow(/launches harness "claude", not "codex"/);
    });
  });
});
