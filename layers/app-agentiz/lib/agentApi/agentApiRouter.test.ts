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
import { AgentProject } from '../../models/AgentProject';
import { AgentRun } from '../../models/AgentRun';
import { AgentTask } from '../../models/AgentTask';
import { AgentTaskComment } from '../../models/AgentTaskComment';
import { createAgentApiRouter, MAX_TASKS_PER_RUN } from './agentApiRouter';
import { issueRunToken, verifyRunToken, RUN_TOKEN_TTL_SEC } from './runToken';

process.env.AGENTIZ_AGENT_TOKEN_SECRET = 'test-secret';

describe('run tokens', () => {
  it('round-trips the run id', () => {
    const issued = issueRunToken('run-1')!;
    expect(verifyRunToken(issued.token)).toBe('run-1');
  });

  it('refuses a token signed for another run', () => {
    const issued = issueRunToken('run-1')!;
    const forged = issued.token.replace('.run-1.', '.run-2.');
    expect(verifyRunToken(forged)).toBeNull();
  });

  it('refuses an expired token and garbage', () => {
    const issued = issueRunToken('run-1', Date.now() - (RUN_TOKEN_TTL_SEC + 5) * 1000)!;
    expect(verifyRunToken(issued.token)).toBeNull();
    expect(verifyRunToken('')).toBeNull();
    expect(verifyRunToken('agr1.a.b')).toBeNull();
  });
});

describe('Agent API', () => {
  let sequelize: Sequelize;
  let server: Server;
  let base: string;
  let project: AgentProject;
  let other: AgentProject;
  let run: AgentRun;
  let token: string;

  const stages = [{ order: 1, role: 'plan', agentRoleKey: 'director', runtime: { mode: 'host' } }];

  async function call(method: string, path: string, body?: unknown, auth = token) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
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
    other = await AgentProject.create({ name: 'Other', slug: 'other', ownerId: 1 } as any);
    const task = await AgentTask.create({ projectId: project.id, externalId: 'local:plan', title: 'Plan', status: 'running', priority: 'normal' } as any);
    run = await AgentRun.create({
      projectId: project.id, taskId: task.id, status: 'running', trigger: 'manual', currentStageIndex: 0,
      pipelineSnapshot: { stages, finalAction: { type: 'none' }, agentApi: true },
    } as any);
    token = issueRunToken(run.id)!.token;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await sequelize.close();
  });

  it('refuses requests without a valid token', async () => {
    expect((await call('GET', '/context', undefined, '')).status).toBe(401);
    expect((await call('GET', '/context', undefined, 'agr1.x.1.y')).status).toBe(401);
  });

  it('refuses the token once the run is over', async () => {
    await run.update({ status: 'succeeded' });
    const { status, json } = await call('GET', '/context');
    expect(status).toBe(401);
    expect(json.error).toContain('succeeded');
  });

  it('refuses a run whose pipeline did not enable the API', async () => {
    await run.update({ pipelineSnapshot: { stages, finalAction: { type: 'none' } } as any });
    expect((await call('GET', '/context')).status).toBe(403);
  });

  it('creates tasks in its own project and filters them by tags', async () => {
    const created = await call('POST', '/tasks', { title: 'Competitor sweep', description: 'Who sells what', tags: ['role:content', 'stage:1'] });
    expect(created.status).toBe(201);
    expect(created.json.projectId).toBe(project.id);
    expect(created.json.externalId).toMatch(/^local:/);
    await call('POST', '/tasks', { title: 'Infra', tags: ['role:devops', 'stage:1'] });
    await AgentTask.create({ projectId: other.id, externalId: 'local:x', title: 'Not yours', status: 'new', priority: 'normal', tags: ['role:content'] } as any);

    const content = await call('GET', '/tasks?tags=role:content');
    expect(content.json.items.map((t: any) => t.title)).toEqual(['Competitor sweep']);
    const stage = await call('GET', '/tasks?allTags=stage:1&skipTags=role:devops');
    expect(stage.json.items.map((t: any) => t.title)).toEqual(['Competitor sweep']);
  });

  it('does not reveal or touch another project\'s task', async () => {
    const foreign = await AgentTask.create({ projectId: other.id, externalId: 'local:y', title: 'Secret', status: 'new', priority: 'normal' } as any);
    expect((await call('GET', `/tasks/${foreign.id}`)).status).toBe(404);
    expect((await call('PATCH', `/tasks/${foreign.id}`, { status: 'done' })).status).toBe(404);
    expect((await call('POST', `/tasks/${foreign.id}/comments`, { body: 'hi' })).status).toBe(404);
  });

  it('edits tags and status and comments as an agent', async () => {
    const created = await call('POST', '/tasks', { title: 'Brief', tags: ['role:web'] });
    const id = created.json.id;
    const patched = await call('PATCH', `/tasks/${id}`, { addTags: ['hold'], removeTags: ['role:web'], status: 'done' });
    expect(patched.status).toBe(200);
    expect(patched.json.tags).toEqual(['hold']);
    expect(patched.json.status).toBe('done');
    expect((await call('PATCH', `/tasks/${id}`, { status: 'running' })).status).toBe(400);

    const comment = await call('POST', `/tasks/${id}/comments`, { body: 'Rework the price block' });
    expect(comment.status).toBe(201);
    const stored = await AgentTaskComment.findByPk(comment.json.id);
    expect(stored?.authorKind).toBe('agent');
    expect(stored?.runId).toBeNull();

    const detail = await call('GET', `/tasks/${id}`);
    expect(detail.json.comments.map((c: any) => c.body)).toContain('Rework the price block');
  });

  it('caps how many tasks one run can create', async () => {
    for (let i = 0; i < MAX_TASKS_PER_RUN; i += 1) {
      expect((await call('POST', '/tasks', { title: `T${i}` })).status).toBe(201);
    }
    expect((await call('POST', '/tasks', { title: 'one too many' })).status).toBe(429);
  });

  it('lists the project\'s runs with their cost', async () => {
    await run.update({ usageEstimatedCostUsd: 0.5, usageTotalTokens: 1000 });
    const { json } = await call('GET', '/runs');
    expect(json.totalCostUsd).toBe(0.5);
    expect(json.items[0].roles).toEqual(['director']);
  });
});
