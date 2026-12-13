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
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import express from 'express';
import { Sequelize } from 'sequelize-typescript';
import * as agentizModels from '../../models';
import { AgentApprovalRequest } from '../../models/AgentApprovalRequest';
import { AgentConfigRevision } from '../../models/AgentConfigRevision';
import { AgentProject } from '../../models/AgentProject';
import { AgentRole } from '../../models/AgentRole';
import { AgentRun } from '../../models/AgentRun';
import { AgentTask } from '../../models/AgentTask';
import { AgentTaskComment } from '../../models/AgentTaskComment';
import { PipelineSpec } from '../../models/PipelineSpec';
import { ApprovalService } from '../../services/ApprovalService';
import { ConfigChangeService, PROPOSAL_TAG_PREFIX, type WorkflowStore } from '../../services/ConfigChangeService';
import { createAgentApiRouter } from './agentApiRouter';
import { pipelineGuard, workflowGuard } from './configGuards';
import { issueRunToken } from './runToken';

process.env.AGENTIZ_AGENT_TOKEN_SECRET = 'test-secret';

const host = { mode: 'host' };
const commentOnly = { type: 'comment_only' };
const directorStages = [{ order: 1, role: 'plan', agentRoleKey: 'director', runtime: host }];

/** In-memory stand-in for the workflow engine's admin API. */
function fakeStore(): WorkflowStore & { specs: Map<string, any> } {
  const specs = new Map<string, any>();
  let n = 0;
  return {
    specs,
    async list(projectId) { return [...specs.values()].filter((s) => s.entity?.id === projectId); },
    async get(id) { return specs.has(id) ? structuredClone(specs.get(id)) : null; },
    async create(name, projectId) {
      const spec = { id: `wf-${++n}`, name, active: false, version: 1, nodes: [] as any[], edges: [] as any[], entity: { model: 'AgentProject', id: projectId } };
      specs.set(spec.id, spec);
      return structuredClone(spec);
    },
    async save(spec: any) {
      const saved = { ...structuredClone(spec), version: (specs.get(spec.id)?.version ?? 0) + 1 };
      specs.set(spec.id, saved);
      return structuredClone(saved);
    },
    async remove(id) { specs.delete(id); },
    async describe() { return { nodeTypes: [] }; },
  };
}

describe('Agent API — director level', () => {
  let sequelize: Sequelize;
  let server: Server;
  let base: string;
  let project: AgentProject;
  let other: AgentProject;
  let task: AgentTask;
  let run: AgentRun;
  let token: string;
  let store: ReturnType<typeof fakeStore>;
  let directorSpec: PipelineSpec;
  let contentSpec: PipelineSpec;
  let content: AgentRole;
  let director: AgentRole;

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
    store = fakeStore();
    ConfigChangeService.useWorkflowStore(store);
    project = await AgentProject.create({ name: 'SMM', slug: 'smm', ownerId: 1 } as any);
    other = await AgentProject.create({ name: 'Other', slug: 'other', ownerId: 1 } as any);
    director = await AgentRole.create({ projectId: project.id, key: 'director', title: 'Director', systemPrompt: 'boss', model: 'claude-opus-5-5' } as any);
    content = await AgentRole.create({ projectId: project.id, key: 'content', title: 'Content', systemPrompt: 'write', model: 'claude-sonnet-5-5' } as any);
    directorSpec = await PipelineSpec.create({
      projectId: project.id, name: 'Director', matchTags: ['director'], isDefault: false, isActive: true,
      spec: { stages: directorStages, finalAction: commentOnly, agentApi: 'director' },
    } as any);
    contentSpec = await PipelineSpec.create({
      projectId: project.id, name: 'Content', matchTags: ['role:content'], isDefault: false, isActive: true,
      spec: { stages: [{ order: 1, role: 'do', agentRoleKey: 'content', runtime: host }], finalAction: commentOnly },
    } as any);
    task = await AgentTask.create({ projectId: project.id, externalId: 'local:plan', title: 'Standup', status: 'running', priority: 'normal' } as any);
    run = await AgentRun.create({
      projectId: project.id, taskId: task.id, status: 'running', trigger: 'manual', currentStageIndex: 0,
      pipelineSpecId: directorSpec.id,
      pipelineSnapshot: { stages: directorStages, finalAction: commentOnly, agentApi: 'director' },
    } as any);
    token = issueRunToken(run.id)!.token;
  });

  afterAll(async () => {
    ConfigChangeService.useWorkflowStore(null);
    await new Promise((resolve) => server.close(resolve));
    await sequelize.close();
  });

  it('keeps configuration closed to the basic level', async () => {
    await run.update({ pipelineSnapshot: { stages: directorStages, finalAction: commentOnly, agentApi: true } as any });
    expect((await call('GET', '/roles')).status).toBe(403);
    expect((await call('GET', '/tasks')).status).toBe(200);
  });

  it('reports its level in /context', async () => {
    expect((await call('GET', '/context')).json.run.level).toBe('director');
  });

  it('edits an employee prompt, records the revision and says so in the thread', async () => {
    const list = await call('GET', '/roles');
    expect(list.json.items.map((r: any) => r.key)).toEqual(['content', 'director']);

    const edited = await call('PATCH', `/roles/${content.id}`, { systemPrompt: 'write shorter', comment: 'too long' });
    expect(edited.status).toBe(200);
    expect((await content.reload()).systemPrompt).toBe('write shorter');

    const revision = await AgentConfigRevision.findByPk(edited.json.revisionId);
    expect(revision).toMatchObject({ entity: 'role', operation: 'update', status: 'applied', runId: run.id, actor: 'agent:director' });
    expect(revision!.before!.systemPrompt).toBe('write');

    const thread = await AgentTaskComment.findAll({ where: { taskId: task.id } });
    expect(thread.some((c) => c.authorKind === 'system' && c.body.includes('systemPrompt'))).toBe(true);
  });

  it('refuses the director itself, the expensive model and tool grants', async () => {
    const own = await call('PATCH', `/roles/${director.id}`, { systemPrompt: 'I am the board now' });
    expect(own.status).toBe(403);
    expect(own.json.code).toBe('board_required');

    const opus = await call('PATCH', `/roles/${content.id}`, { model: 'claude-opus-5-5' });
    expect(opus.status).toBe(403);
    expect(opus.json.reasons.join(' ')).toContain('opus');

    expect((await call('PATCH', `/roles/${content.id}`, { model: 'claude-haiku-5-5' })).status).toBe(200);
    expect((await call('PATCH', `/roles/${content.id}`, { allowedTools: ['Bash'] })).status).toBe(403);
  });

  it('creates a new employee and its pipeline', async () => {
    const role = await call('POST', '/roles', { key: 'seo', title: 'SEO', systemPrompt: 'rank', model: 'claude-sonnet-5-5' });
    expect(role.status).toBe(201);
    const spec = await call('POST', '/pipeline-specs', {
      name: 'SEO', matchTags: ['role:seo'],
      spec: { stages: [{ order: 1, role: 'do', agentRoleKey: 'seo', runtime: host }], finalAction: commentOnly },
    });
    expect(spec.status).toBe(201);
    expect(await PipelineSpec.count({ where: { projectId: project.id } })).toBe(3);
  });

  it('edits stages of an employee pipeline but not its API level or its own pipeline', async () => {
    const stages = [
      { order: 1, role: 'do', agentRoleKey: 'content', runtime: host },
      { order: 2, role: 'review', agentRoleKey: 'director', runtime: host },
    ];
    const withDirector = await call('PATCH', `/pipeline-specs/${contentSpec.id}`, { spec: { stages, finalAction: commentOnly } });
    expect(withDirector.status).toBe(403);

    const twoStage = [{ order: 1, role: 'do', agentRoleKey: 'content', runtime: host }, { order: 2, role: 'review', agentRoleKey: 'content', runtime: host }];
    expect((await call('PATCH', `/pipeline-specs/${contentSpec.id}`, { spec: { stages: twoStage, finalAction: commentOnly } })).status).toBe(200);
    expect((await contentSpec.reload()).spec.stages).toHaveLength(2);

    const api = await call('PATCH', `/pipeline-specs/${contentSpec.id}`, { spec: { stages: twoStage, finalAction: commentOnly, agentApi: true } });
    expect(api.status).toBe(403);
    expect((await call('PATCH', `/pipeline-specs/${directorSpec.id}`, { matchTags: ['x'] })).status).toBe(403);
  });

  it('cannot see or touch another project', async () => {
    const foreign = await AgentRole.create({ projectId: other.id, key: 'x', title: 'X' } as any);
    expect((await call('GET', `/roles/${foreign.id}`)).status).toBe(404);
    expect((await call('PATCH', `/roles/${foreign.id}`, { title: 'mine' })).status).toBe(404);
    const flow = await store.create('Foreign', other.id);
    expect((await call('GET', `/workflows/${flow.id}`)).status).toBe(404);
  });

  it('reshapes a flow but leaves the board gate and notifications alone', async () => {
    const flow = await store.create('W5', project.id);
    await store.save({
      ...flow, active: true,
      nodes: [
        { id: 't', type: 'agentiz.task.trigger', config: { event: 'agentiz.task.created', projectId: project.id } },
        { id: 'gate', type: 'agentiz.approval', config: { title: 'Board' } },
      ],
      edges: [{ from: 't', to: 'gate' }],
    } as any);

    const current = (await call('GET', `/workflows/${flow.id}`)).json;
    const withMatch = {
      nodes: [...current.nodes, { id: 'm', type: 'agentiz.task.match', config: { tags: 'board:decision' } }],
      edges: [{ from: 't', to: 'm' }, { from: 'm', fromPort: 'match', to: 'gate' }],
    };
    expect((await call('PUT', `/workflows/${flow.id}`, withMatch)).status).toBe(200);

    const gateChanged = { ...withMatch, nodes: withMatch.nodes.map((n: any) => (n.id === 'gate' ? { ...n, config: { title: 'Auto' } } : n)) };
    expect((await call('PUT', `/workflows/${flow.id}`, gateChanged)).status).toBe(403);

    const gateRemoved = { nodes: withMatch.nodes.filter((n: any) => n.id !== 'gate'), edges: [{ from: 't', to: 'm' }] };
    expect((await call('PUT', `/workflows/${flow.id}`, gateRemoved)).status).toBe(403);

    const notify = { ...withMatch, nodes: [...withMatch.nodes, { id: 'n', type: 'agentiz.notify', config: { title: 'hi' } }] };
    expect((await call('PUT', `/workflows/${flow.id}`, notify)).status).toBe(403);

    const deactivate = await call('POST', `/workflows/${flow.id}/deactivate`);
    expect(deactivate.status).toBe(403);
    expect(deactivate.json.reasons.join(' ')).toContain('совет');
  });

  it('creates, fills and switches its own flows', async () => {
    const created = await call('POST', '/workflows', { name: 'W8 Weekly review' });
    expect(created.status).toBe(201);
    const id = created.json.workflow.id;
    expect(store.specs.get(id).entity.id).toBe(project.id);

    const allProjects = { nodes: [{ id: 't', type: 'agentiz.task.trigger', config: { event: 'agentiz.task.created' } }], edges: [] as any[] };
    expect((await call('PUT', `/workflows/${id}`, allProjects)).status).toBe(403);

    const graph = {
      nodes: [
        { id: 'cron', type: 'trigger.cron', config: { dailyAt: '06:00' } },
        { id: 'make', type: 'agentiz.task.create', config: { projectId: project.id, title: 'Weekly', tags: 'director' } },
      ],
      edges: [{ from: 'cron', to: 'make' }],
    };
    expect((await call('PUT', `/workflows/${id}`, graph)).status).toBe(200);
    expect((await call('POST', `/workflows/${id}/activate`)).status).toBe(200);
    expect(store.specs.get(id).active).toBe(true);
    expect((await call('POST', `/workflows/${id}/deactivate`)).status).toBe(200);
  });

  it('files a refused change for the board and applies it once approved', async () => {
    const refused = await call('PATCH', `/roles/${content.id}`, { model: 'claude-opus-5-5' });
    expect(refused.status).toBe(403);

    const proposal = await call('POST', '/config/proposals', {
      entity: 'role', operation: 'update', id: content.id, values: { model: 'claude-opus-5-5' }, reason: 'naming needs depth',
    });
    expect(proposal.status).toBe(201);
    const boardTask = await AgentTask.findByPk(proposal.json.task.id);
    expect(boardTask!.tags).toEqual(['board:decision', `${PROPOSAL_TAG_PREFIX}${proposal.json.revisionId}`]);
    expect(boardTask!.description).toContain('opus');
    expect((await content.reload()).model).toBe('claude-sonnet-5-5');

    const approval = await AgentApprovalRequest.create({
      projectId: project.id, taskId: boardTask!.id, assigneeToken: 'board', title: 'Decide', status: 'approved', decisionComment: 'ok',
    } as any);
    await ConfigChangeService.onApprovalDecided(approval);
    expect((await content.reload()).model).toBe('claude-opus-5-5');
    expect((await AgentConfigRevision.findByPk(proposal.json.revisionId))!.status).toBe('applied');
  });

  it('a proposal opens its own board decision, and deciding it applies the change', async () => {
    const proposal = await call('POST', '/config/proposals', {
      entity: 'role', operation: 'update', id: content.id, values: { model: 'claude-opus-5-5' }, reason: 'naming needs depth',
    });
    const opened = await AgentApprovalRequest.findAll({ where: { taskId: proposal.json.task.id } });
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ status: 'pending', category: 'Решения совета' });
    await ApprovalService.decide({ approvalId: opened[0].id, actor: { id: 1, isAdministrator: true }, decision: 'approved' });
    expect((await content.reload()).model).toBe('claude-opus-5-5');
  });

  it('a rejected proposal changes nothing', async () => {
    const proposal = await call('POST', '/config/proposals', { entity: 'role', operation: 'delete', id: content.id, reason: 'unused' });
    expect(proposal.status).toBe(201);
    const approval = await AgentApprovalRequest.create({
      projectId: project.id, taskId: proposal.json.task.id, assigneeToken: 'board', title: 'Decide', status: 'rejected', decisionComment: 'keep it',
    } as any);
    await ConfigChangeService.onApprovalDecided(approval);
    expect(await AgentRole.findByPk(content.id)).not.toBeNull();
    expect((await AgentConfigRevision.findByPk(proposal.json.revisionId))!.status).toBe('rejected');
  });

  it('rolls a change back', async () => {
    const edited = await call('PATCH', `/roles/${content.id}`, { systemPrompt: 'worse' });
    const back = await call('POST', `/config/revisions/${edited.json.revisionId}/rollback`);
    expect(back.status).toBe(200);
    expect((await content.reload()).systemPrompt).toBe('write');
    expect((await call('GET', '/config/revisions')).json.items.map((r: any) => r.operation)).toEqual(['rollback', 'update']);
  });

  it('stops a runaway run after the per-run limit', async () => {
    for (let i = 0; i < 10; i += 1) {
      expect((await call('PATCH', `/roles/${content.id}`, { title: `C${i}` })).status).toBe(200);
    }
    expect((await call('PATCH', `/roles/${content.id}`, { title: 'one more' })).status).toBe(429);
  });
});

describe('config guards', () => {
  const ctx = { projectId: 'p', ownRoleKeys: ['director'], ownSpecId: 'own' };
  const stage = { order: 1, role: 'do', agentRoleKey: 'content', runtime: { mode: 'host' } } as any;

  it('keeps the directory, commit target and hooks the board granted', () => {
    const granted = { stages: [stage], finalAction: { type: 'commit' }, source: { type: 'worker_workspace', workspace: { workerId: 'w', path: '/a' } } } as any;
    expect(pipelineGuard(ctx, { id: 's', spec: granted }, { id: 's', spec: { ...granted, source: { type: 'worker_workspace', workspace: { workerId: 'w', path: '/b' } } } }, [])).toHaveLength(1);
    expect(pipelineGuard(ctx, { id: 's', spec: granted }, { id: 's', spec: { ...granted, finalAction: { type: 'commit_and_pr' } } }, [])).toHaveLength(1);
    expect(pipelineGuard(ctx, { id: 's', spec: granted }, { id: 's', spec: { ...granted, finalAction: { type: 'comment_only' } } }, [])).toEqual([]);
    expect(pipelineGuard(ctx, null, { spec: granted }, [granted])).toEqual([]);
    expect(pipelineGuard(ctx, null, { spec: granted }, [])).toHaveLength(3); // source, finalAction, runtime
    expect(pipelineGuard(ctx, { id: 's', spec: granted }, { id: 's', spec: { ...granted, hooks: { before: [{ run: 'rm -rf /' }] } } }, [])).toHaveLength(1);
  });

  it('leaves the choice of a stage\'s harness (which subscription pays) to the board', () => {
    const base = { stages: [stage], finalAction: { type: 'comment_only' }, source: { type: 'worker_workspace', workspace: { workerId: 'w', path: '/a' } } } as any;
    const pinned = { ...base, stages: [{ ...stage, harness: 'codex' }] };
    expect(pipelineGuard(ctx, { id: 's', spec: base }, { id: 's', spec: pinned }, [])).toEqual([expect.stringContaining('харнесс стадии')]);
    expect(pipelineGuard(ctx, { id: 's', spec: pinned }, { id: 's', spec: { ...pinned, finalAction: { type: 'none' } } }, [])).toEqual([]);
    expect(pipelineGuard(ctx, { id: 's', spec: pinned }, { id: 's', spec: base }, [])).toHaveLength(1);
  });

  it('refuses a flow that runs another project\'s pipeline', () => {
    const graph = { nodes: [{ id: 'p', type: 'agentiz.pipeline', config: { specId: 'foreign' } }] };
    expect(workflowGuard(ctx, null, graph, new Set(['mine']))).toHaveLength(1);
    expect(workflowGuard(ctx, null, { nodes: [{ id: 'p', type: 'agentiz.pipeline', config: { specId: 'mine' } }] }, new Set(['mine']))).toEqual([]);
  });
});
