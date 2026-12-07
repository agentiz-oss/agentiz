import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nodeknit/app-adminizer', () => ({
  AdminizerField: (): PropertyDecorator => (_target: object, _key: string | symbol): void => {},
  AdminizerModel: (): ClassDecorator => (_target: Function): void => {},
  AbstractNotificationService: class {},
}));
import { Sequelize } from 'sequelize-typescript';
import * as agentizModels from '../../models';
import { AgentProject } from '../../models/AgentProject';
import { AgentWorkflowSpec } from '../../models/AgentWorkflowSpec';
import { applyVariables, defineVariable, listVariables, resolveNodeConfig, setVariable } from './variables';

/**
 * `{{vars.<key>}}` in a node config: what a graph reads instead of a hard number, so that
 * «публикуй через 10 минут» is one value and not an edit of the graph.
 */
describe('workflow variables', () => {
  let sequelize: Sequelize;
  let projectId: string;
  let specId: string;

  beforeAll(async () => {
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false, models: Object.values(agentizModels) as any[] });
  });
  afterAll(async () => { await sequelize.close(); });
  beforeEach(async () => {
    await sequelize.sync({ force: true });
    projectId = (await AgentProject.create({ slug: 'op', name: 'open post', isActive: true } as any)).id;
    specId = (await AgentWorkflowSpec.create({ name: 'flow', active: true, version: 1, projectId,
      spec: { nodes: [{ id: 'go', type: 'trigger.cron', config: { everyMinutes: 10 } }], edges: [] } } as any)).id;
  });

  it('a whole-string reference keeps its type, an inline one becomes text, an unknown one drops the key', () => {
    const vars = new Map<string, unknown>([['quiet', 10], ['on', false], ['name', 'next']]);
    expect(applyVariables({
      quietMinutes: '{{vars.quiet}}',
      enabled: '{{ vars.on }}',
      title: 'ветка {{vars.name}}, {{payload.count}} задач',
      minCount: '{{vars.missing}}',
      list: ['{{vars.name}}', 'x'],
      plain: 3,
    }, vars)).toEqual({
      quietMinutes: 10,
      enabled: false,
      title: 'ветка next, {{payload.count}} задач',
      list: ['next', 'x'],
      plain: 3,
    });
  });

  it('a config without vars is returned as is — the legacy graph costs nothing and changes nothing', async () => {
    const config = { quietMinutes: 60, title: '{{payload.count}}' };
    expect(await resolveNodeConfig({ id: specId, providerId: 'agentiz' }, config)).toBe(config);
  });

  it('resolves from the flow\'s own project only', async () => {
    await defineVariable(projectId, { key: 'quiet', type: 'number', value: 10, min: 0, max: 1440 }, 'test');
    const other = (await AgentProject.create({ slug: 'other', name: 'other', isActive: true } as any)).id;
    await defineVariable(other, { key: 'quiet', type: 'number', value: 99 }, 'test');
    expect(await resolveNodeConfig({ id: specId, providerId: 'agentiz' }, { quietMinutes: '{{vars.quiet}}' })).toEqual({ quietMinutes: 10 });
  });

  it('a write is checked against type, bounds and agentWritable, and reports the previous value', async () => {
    await defineVariable(projectId, { key: 'quiet', type: 'number', value: 60, min: 0, max: 1440, description: 'тишина перед публикацией' }, 'test');
    await defineVariable(projectId, { key: 'locked', type: 'number', value: 1, agentWritable: false }, 'test');
    await expect(setVariable(projectId, 'quiet', 'много', 'agent:r1', { byAgent: true })).rejects.toThrow(/число/);
    await expect(setVariable(projectId, 'quiet', 5000, 'agent:r1', { byAgent: true })).rejects.toThrow(/не больше 1440/);
    await expect(setVariable(projectId, 'locked', 2, 'agent:r1', { byAgent: true })).rejects.toThrow(/нельзя/);
    const result = await setVariable(projectId, 'quiet', '10', 'agent:r1', { byAgent: true });
    expect(result.previous).toBe(60);
    expect(result.variable.value).toBe(10);
    expect((await listVariables(projectId)).find((item) => item.key === 'quiet')!.updatedBy).toBe('agent:r1');
  });

  it('an action must name a node of a workflow of the same project', async () => {
    await expect(defineVariable(projectId, { key: 'publishNow', type: 'action', value: { specId, nodeId: 'nope' } }, 'test')).rejects.toThrow(/нет узла/);
    const view = await defineVariable(projectId, { key: 'publishNow', type: 'action', value: { specId, nodeId: 'go' } }, 'test');
    expect(view.value).toEqual({ specId, nodeId: 'go' });
    const other = (await AgentProject.create({ slug: 'o2', name: 'o2', isActive: true } as any)).id;
    await expect(defineVariable(other, { key: 'publishNow', type: 'action', value: { specId, nodeId: 'go' } }, 'test')).rejects.toThrow(/не принадлежит/);
  });
});
