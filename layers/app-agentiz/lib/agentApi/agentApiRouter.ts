import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { Op } from 'sequelize';
import { AgentProject } from '../../models/AgentProject';
import { AgentRun } from '../../models/AgentRun';
import { AgentTask } from '../../models/AgentTask';
import { AgentTaskComment } from '../../models/AgentTaskComment';
import { AgentTaskService, TaskServiceError, TASK_STATUSES } from '../../services/AgentTaskService';
import { TaskDependencyError, TaskDependencyService } from '../../services/TaskDependencyService';
import type { AgentTaskStatus } from '../../types/agentiz';
import { verifyRunToken } from './runToken';
import { agentApiLevel } from './level';
import { mountDirectorRoutes } from './directorRoutes';
import { mountRequestRoutes } from './requestRoutes';

/**
 * Agent API — what an agent inside a running pipeline may do to its own project.
 *
 * The caller is a run, not a person: it authenticates with the run token the worker received for
 * this job (`AgentWorkerApiService.issueSecrets`, only for specs with `agentApi: true`). Everything
 * is scoped to that run's project — there is no projectId parameter anywhere, so a token cannot be
 * pointed at another project — and the token stops working as soon as the run is no longer active.
 *
 * Deliberately small: read and write tasks, their tags and threads, and read the project's runs with
 * their cost. With `agentApi: "director"` the run also manages this project's roles, pipeline specs
 * and workflows behind server-side guards (directorRoutes.ts, configGuards.ts). Workers,
 * repositories, subscriptions and other projects stay admin-only (MCP with the admin key).
 */
export const AGENT_API_BASE = '/api/agentiz/agent/v1';

const ACTIVE_RUN_STATUSES = new Set(['pending', 'running', 'waiting_input']);
/** Statuses an agent may set by hand. Pipeline-owned ones are refused by AgentTaskService anyway. */
const AGENT_SETTABLE_STATUSES = new Set<AgentTaskStatus>(['new', 'done', 'cancelled', 'ignored']);
/** A runaway planner must not flood the project: tasks one run may create. */
export const MAX_TASKS_PER_RUN = Number(process.env.AGENTIZ_AGENT_API_MAX_TASKS_PER_RUN ?? 40);
const MAX_SCAN = 2000;

interface AgentScope {
  run: AgentRun;
  projectId: string;
}

type ScopedRequest = Request & { agentScope?: AgentScope };

class AgentApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

/** Counts per run live on a Symbol.for global: under tsx a module can load twice (see AGENTS.md). */
const COUNTER_KEY = Symbol.for('agentiz.agentApi.createdPerRun');
function createdCounter(): Map<string, number> {
  const holder = globalThis as unknown as Record<symbol, Map<string, number> | undefined>;
  if (!holder[COUNTER_KEY]) holder[COUNTER_KEY] = new Map();
  return holder[COUNTER_KEY]!;
}

function bearer(req: Request): string {
  const header = req.headers.authorization ?? '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

async function authenticate(req: ScopedRequest, res: Response, next: NextFunction) {
  try {
    const runId = verifyRunToken(bearer(req));
    if (!runId) throw new AgentApiError(401, 'Run token missing, malformed or expired');
    const run = await AgentRun.findByPk(runId);
    if (!run) throw new AgentApiError(401, 'Run not found');
    if (!ACTIVE_RUN_STATUSES.has(run.status)) {
      throw new AgentApiError(401, `Run is ${run.status}: its token is no longer valid`);
    }
    if (agentApiLevel(run.pipelineSnapshot) === 0) {
      throw new AgentApiError(403, 'This run\'s pipeline does not enable the Agent API (spec.agentApi)');
    }
    req.agentScope = { run, projectId: run.projectId };
    next();
  } catch (error) {
    sendError(res, error);
  }
}

function sendError(res: Response, error: unknown) {
  if (error instanceof AgentApiError || error instanceof TaskServiceError || error instanceof TaskDependencyError) {
    return res.status(error.status).json({ error: error.message });
  }
  return res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
}

function scope(req: ScopedRequest): AgentScope {
  if (!req.agentScope) throw new AgentApiError(401, 'Not authenticated');
  return req.agentScope;
}

function list(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(list);
  if (typeof value !== 'string') return [];
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

function tagList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((tag) => typeof tag !== 'string' || !tag.trim())) {
    throw new AgentApiError(400, `${field} must be an array of non-empty strings`);
  }
  return [...new Set((value as string[]).map((tag) => tag.trim()))];
}

function taskView(task: AgentTask) {
  return {
    id: task.id,
    externalId: task.externalId,
    title: task.title,
    status: task.status,
    workflowStatus: task.workflowStatus ?? null,
    priority: task.priority,
    tags: task.tags ?? [],
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

async function projectTask(projectId: string, taskId: string): Promise<AgentTask> {
  const task = await AgentTask.findByPk(taskId);
  // Another project's task answers exactly like a missing one: the token must not reveal it exists.
  if (!task || task.projectId !== projectId) throw new AgentApiError(404, 'Task not found');
  return task;
}

/**
 * Who may draw the task graph: the director level. A role that thinks its task needs another one
 * first says so in its report («Запросы директору»); it does not rewire the plan itself.
 */
function requireDirector(run: AgentRun, what: string): void {
  if (agentApiLevel(run.pipelineSnapshot) !== 2) {
    throw new AgentApiError(403, `${what}: only the director level (spec.agentApi "director") manages task dependencies`);
  }
}

function actorFor(run: AgentRun): { id: number | null; name: string } {
  const roles = (run.pipelineSnapshot?.stages ?? []).map((stage) => stage.agentRoleKey).filter(Boolean);
  return { id: null, name: `agent:${roles.join('+') || 'run'}` };
}

async function noteVariable(run: AgentRun, body: string): Promise<void> {
  await AgentTaskComment.create({
    taskId: run.taskId,
    authorKind: 'system',
    authorName: actorFor(run).name,
    authorId: null,
    runId: null,
    body,
    externalId: null,
    externalUrl: null,
    meta: { kind: 'workflow.variable', silent: true, viaRunId: run.id },
  } as any).catch(() => {});
}

const wrap = (handler: (req: ScopedRequest, res: Response) => Promise<unknown>) =>
  (req: ScopedRequest, res: Response) => handler(req, res).catch((error) => sendError(res, error));

export function createAgentApiRouter(): Router {
  const router = express.Router();
  router.use(express.json({ limit: '1mb' }));
  router.use(authenticate);

  /** Who am I: the project, this run, and the task it is working on. */
  router.get('/context', wrap(async (req, res) => {
    const { run, projectId } = scope(req);
    const [project, task] = await Promise.all([AgentProject.findByPk(projectId), AgentTask.findByPk(run.taskId)]);
    res.json({
      project: project ? { id: project.id, name: project.name, slug: project.slug } : null,
      run: {
        id: run.id,
        status: run.status,
        roles: (run.pipelineSnapshot?.stages ?? []).map((stage) => stage.agentRoleKey),
        level: agentApiLevel(run.pipelineSnapshot) === 2 ? 'director' : 'basic',
        tasksCreated: createdCounter().get(run.id) ?? 0,
        maxTasksPerRun: MAX_TASKS_PER_RUN,
      },
      task: task ? taskView(task) : null,
    });
  }));

  /**
   * Tasks of the project. `tags` = any of them, `allTags` = every one of them, `skipTags` = none of
   * them, `status` = comma list, `q` = substring of title/description. Newest change first.
   */
  router.get('/tasks', wrap(async (req, res) => {
    const { projectId } = scope(req);
    const statuses = list(req.query.status);
    const anyTags = list(req.query.tags);
    const allTags = list(req.query.allTags);
    const skipTags = list(req.query.skipTags);
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);

    const where: Record<string | symbol, unknown> = { projectId };
    if (statuses.length) where.status = { [Op.in]: statuses };
    if (q) {
      where[Op.or] = [{ title: { [Op.like]: `%${q}%` } }, { description: { [Op.like]: `%${q}%` } }];
    }
    // Tags are a JSON column, filtered here rather than in SQL: SQLite and Postgres share no JSON
    // operators (same reason as AgentTaskService.list).
    const rows = await AgentTask.findAll({ where, order: [['updatedAt', 'DESC']], limit: MAX_SCAN });
    const matched = rows.filter((task) => {
      const tags = task.tags ?? [];
      if (anyTags.length && !anyTags.some((tag) => tags.includes(tag))) return false;
      if (allTags.length && !allTags.every((tag) => tags.includes(tag))) return false;
      if (skipTags.some((tag) => tags.includes(tag))) return false;
      return true;
    });
    res.json({ total: matched.length, items: matched.slice(0, limit).map(taskView) });
  }));

  /** One task with its description and the whole thread, oldest comment first. */
  router.get('/tasks/:taskId', wrap(async (req, res) => {
    const { projectId } = scope(req);
    const task = await projectTask(projectId, String(req.params.taskId));
    const comments = await AgentTaskComment.findAll({ where: { taskId: task.id }, order: [['createdAt', 'ASC']] });
    const dependencies = await TaskDependencyService.list(task.id);
    res.json({
      ...taskView(task),
      description: task.description ?? '',
      waitsFor: dependencies.waitsFor,
      waitedBy: dependencies.waitedBy,
      comments: comments.map((comment) => ({
        id: comment.id,
        authorKind: comment.authorKind,
        authorName: comment.authorName,
        runId: comment.runId,
        body: comment.body,
        createdAt: comment.createdAt,
      })),
    });
  }));

  router.post('/tasks', wrap(async (req, res) => {
    const { run, projectId } = scope(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.title !== 'string' || !body.title.trim()) throw new AgentApiError(400, 'title is required');
    if (body.waitsFor !== undefined) requireDirector(run, 'waitsFor');
    const counter = createdCounter();
    const created = counter.get(run.id) ?? 0;
    if (created >= MAX_TASKS_PER_RUN) {
      throw new AgentApiError(429, `This run already created ${created} tasks (limit ${MAX_TASKS_PER_RUN}); finish and let the next run continue`);
    }
    counter.set(run.id, created + 1);
    try {
      const task = await AgentTaskService.create({
        projectId,
        title: body.title,
        description: typeof body.description === 'string' ? body.description : undefined,
        tags: tagList(body.tags, 'tags'),
        priority: typeof body.priority === 'string' ? body.priority : undefined,
        createdBy: 'agent',
        waitsFor: body.waitsFor,
      }, actorFor(run));
      if (body.waitsFor !== undefined) {
        const dependencies = await TaskDependencyService.list(String(task.id));
        res.status(201).json({ ...task, waitsFor: dependencies.waitsFor });
        return;
      }
      res.status(201).json(task);
    } catch (error) {
      counter.set(run.id, created);
      throw error;
    }
  }));

  /**
   * Edit a task: `tags` replaces the set, `addTags` / `removeTags` change it, `status` may be one of
   * new / done / cancelled / ignored. Every change is written into the task's thread.
   */
  router.patch('/tasks/:taskId', wrap(async (req, res) => {
    const { run, projectId } = scope(req);
    const task = await projectTask(projectId, String(req.params.taskId));
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Parameters<typeof AgentTaskService.update>[1] = {};

    const replace = tagList(body.tags, 'tags');
    const add = tagList(body.addTags, 'addTags') ?? [];
    const remove = tagList(body.removeTags, 'removeTags') ?? [];
    if (replace || add.length || remove.length) {
      const next = new Set(replace ?? task.tags ?? []);
      add.forEach((tag) => next.add(tag));
      remove.forEach((tag) => next.delete(tag));
      patch.tags = [...next];
    }
    if (body.status !== undefined) {
      if (typeof body.status !== 'string' || !TASK_STATUSES.includes(body.status as AgentTaskStatus)) {
        throw new AgentApiError(400, `Unknown status "${String(body.status)}"`);
      }
      if (!AGENT_SETTABLE_STATUSES.has(body.status as AgentTaskStatus)) {
        throw new AgentApiError(400, `An agent may set status to ${[...AGENT_SETTABLE_STATUSES].join(', ')} only`);
      }
      patch.status = body.status;
    }
    if (typeof body.title === 'string') patch.title = body.title;
    if (typeof body.description === 'string') patch.description = body.description;
    if (typeof body.priority === 'string') patch.priority = body.priority;

    res.json(await AgentTaskService.update(task.id, patch, actorFor(run)));
  }));

  /**
   * The task graph. `GET /dependencies` — every task that still waits or is blocked, with what it
   * waits for, plus the bottlenecks (awaited tasks ranked by how many they hold up); add
   * `includeReleased=true` for history.
   *
   * `POST /tasks/:id/dependencies {waitsFor: [{taskId | approvalId, condition?, note?}]}` — make a
   * task wait (condition `done` = accepted / answered, `settled` = closed in any way, `approved` =
   * the board said «да»). An existing edge gets the new condition. A cycle is a 409.
   * `DELETE /tasks/:id/dependencies/:awaitedTaskId` — stop waiting for one; without the last part,
   * for everything. A task left with nothing to wait for is started (`agentiz.task.released`).
   * Writes are director-level; every change is noted in the task's thread.
   */
  router.get('/dependencies', wrap(async (req, res) => {
    const { projectId } = scope(req);
    res.json(await TaskDependencyService.overview(projectId, { includeReleased: req.query.includeReleased === 'true' }));
  }));

  router.get('/tasks/:taskId/dependencies', wrap(async (req, res) => {
    const { projectId } = scope(req);
    const task = await projectTask(projectId, String(req.params.taskId));
    res.json(await TaskDependencyService.list(task.id));
  }));

  router.post('/tasks/:taskId/dependencies', wrap(async (req, res) => {
    const { run, projectId } = scope(req);
    requireDirector(run, 'dependencies');
    const task = await projectTask(projectId, String(req.params.taskId));
    const body = (req.body ?? {}) as Record<string, unknown>;
    const waitsFor = body.waitsFor ?? (body.taskId || body.approvalId ? [body] : undefined);
    res.status(201).json({ waitsFor: await TaskDependencyService.add(task.id, waitsFor, actorFor(run)) });
  }));

  const removeDependency = wrap(async (req, res) => {
    const { run, projectId } = scope(req);
    requireDirector(run, 'dependencies');
    const task = await projectTask(projectId, String(req.params.taskId));
    const awaited = req.params.awaitedTaskId ? String(req.params.awaitedTaskId) : null;
    res.json({ waitsFor: await TaskDependencyService.remove(task.id, awaited, actorFor(run)) });
  });
  router.delete('/tasks/:taskId/dependencies/:awaitedTaskId', removeDependency);
  router.delete('/tasks/:taskId/dependencies', removeDependency);

  /**
   * Write into a task's thread. Written as an `agent` comment without a runId, so — unlike a run's
   * own report — it does fire `agentiz.task.trigger` "commented" for flows whose `authorKind`
   * includes agent. That is how a reviewer or the director sends work back for another round.
   */
  router.post('/tasks/:taskId/comments', wrap(async (req, res) => {
    const { run, projectId } = scope(req);
    const task = await projectTask(projectId, String(req.params.taskId));
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.body !== 'string' || !body.body.trim()) throw new AgentApiError(400, 'body is required');
    const comment = await AgentTaskService.addComment(task.id, {
      authorKind: 'agent',
      authorName: actorFor(run).name,
      body: body.body,
      meta: { via: 'agent-api', viaRunId: run.id },
    });
    res.status(201).json(comment);
  }));

  /**
   * The project's runs with what they cost — for budget control. `since` = ISO date, `limit` ≤ 500.
   * Each run lists the role keys of its stages, so spend can be summed per role.
   */
  router.get('/runs', wrap(async (req, res) => {
    const { projectId } = scope(req);
    const where: Record<string, unknown> = { projectId };
    if (typeof req.query.since === 'string' && req.query.since) {
      const since = new Date(req.query.since);
      if (Number.isNaN(since.getTime())) throw new AgentApiError(400, 'since must be an ISO date');
      where.createdAt = { [Op.gte]: since };
    }
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
    const runs = await AgentRun.findAll({ where, order: [['createdAt', 'DESC']], limit });
    const items = runs.map((item) => ({
      id: item.id,
      taskId: item.taskId,
      status: item.status,
      verdict: item.verdict,
      roles: (item.pipelineSnapshot?.stages ?? []).map((stage) => stage.agentRoleKey),
      createdAt: item.createdAt,
      finishedAt: item.finishedAt,
      totalTokens: item.usageTotalTokens,
      estimatedCostUsd: item.usageEstimatedCostUsd,
    }));
    const totalCostUsd = items.reduce((sum, item) => sum + (item.estimatedCostUsd ?? 0), 0);
    res.json({ total: items.length, totalCostUsd, items });
  }));

  /**
   * Workflow variables of the project (lib/workflow/variables.ts): the knobs its flows read as
   * `{{vars.<key>}}`, plus `action` ones — triggers this run may fire by name. Reading is free;
   * a write or a run is refused where the administrator left `agentWritable` off, checked against
   * the variable's type and bounds, and noted in the run's own task so a person sees who turned
   * what. Silent note: it must not wake a comment trigger.
   */
  router.get('/variables', wrap(async (req, res) => {
    const { projectId } = scope(req);
    const { listVariables } = await import('../workflow/variables');
    res.json({ items: await listVariables(projectId) });
  }));

  router.put('/variables/:key', wrap(async (req, res) => {
    const { run, projectId } = scope(req);
    const key = String(req.params.key);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!('value' in body)) throw new AgentApiError(400, 'value is required');
    const { setVariable } = await import('../workflow/variables');
    let result;
    try {
      result = await setVariable(projectId, key, body.value, `agent:${run.id}`, { byAgent: true });
    } catch (error) {
      throw new AgentApiError(400, (error as Error).message);
    }
    await noteVariable(run, `Переменная процессов «${key}»: ${JSON.stringify(result.previous)} → ${JSON.stringify(result.variable.value)}`);
    res.json(result);
  }));

  router.post('/variables/:key/run', wrap(async (req, res) => {
    const { run, projectId } = scope(req);
    const key = String(req.params.key);
    const { runAction } = await import('../workflow/variables');
    let result;
    try {
      result = await runAction(projectId, key, { byAgent: true, payload: { requestedByRunId: run.id } });
    } catch (error) {
      throw new AgentApiError(400, (error as Error).message);
    }
    await noteVariable(run, `Запущено действие «${key}» (процесс ${result.specId}, запуск ${result.workflowRunId})`);
    res.status(202).json(result);
  }));

  // A request to people is a task too, so it spends the same per-run budget as POST /tasks.
  mountRequestRoutes(router, {
    take(run) {
      const counter = createdCounter();
      const created = counter.get(run.id) ?? 0;
      if (created >= MAX_TASKS_PER_RUN) {
        throw new AgentApiError(429, `This run already created ${created} tasks (limit ${MAX_TASKS_PER_RUN}); finish and let the next run continue`);
      }
      counter.set(run.id, created + 1);
      return () => counter.set(run.id, created);
    },
  });

  mountDirectorRoutes(router);

  return router;
}
