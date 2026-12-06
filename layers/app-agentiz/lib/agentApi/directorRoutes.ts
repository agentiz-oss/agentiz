import type { Request, Response, Router } from 'express';
import { AgentConfigRevision, type ConfigEntity, type ConfigOperation } from '../../models/AgentConfigRevision';
import { AgentHarnessSubscription } from '../../models/AgentHarnessSubscription';
import { AgentRole } from '../../models/AgentRole';
import type { AgentRun } from '../../models/AgentRun';
import { PipelineSpec } from '../../models/PipelineSpec';
import { BoardRequiredError, ConfigChangeError, ConfigChangeService, type Caller, type ChangeRequest } from '../../services/ConfigChangeService';
import { pipelineSpecSchema, PIPELINE_SPEC_RULES } from '../../services/PipelineSpecValidation';
import { agentApiLevel } from './level';

/**
 * The director level of the Agent API (`spec.agentApi: "director"`): this project's roles,
 * pipeline specs and workflows, read-only capacity, the history of changes, rollbacks and
 * proposals to the board. The rules of what may change live in configGuards.ts; a refused write
 * answers 403 with `code: "board_required"` and the reasons, and the same body sent to
 * POST /config/proposals becomes a board:decision task that applies itself once approved.
 */

type Scoped = Request & { agentScope?: { run: AgentRun; projectId: string } };

function sendError(res: Response, error: unknown) {
  if (error instanceof BoardRequiredError) {
    return res.status(403).json({
      error: error.message,
      code: 'board_required',
      reasons: error.reasons,
      hint: 'Отправь то же тело в POST /config/proposals с полем reason — совет решит, и изменение применится само.',
    });
  }
  if (error instanceof ConfigChangeError) return res.status(error.status).json({ error: error.message });
  // Model-level validation (spec shape, workspace ownership) is the caller's mistake, not ours.
  if (error instanceof Error && error.name === 'PipelineSpecError') return res.status(400).json({ error: error.message });
  const status = (error as { status?: number }).status;
  return res.status(typeof status === 'number' ? status : 500).json({ error: error instanceof Error ? error.message : String(error) });
}

const wrap = (handler: (req: Scoped, res: Response) => Promise<unknown>) =>
  (req: Scoped, res: Response) => handler(req, res).catch((error) => sendError(res, error));

function caller(req: Scoped): Caller {
  const scope = req.agentScope;
  if (!scope) throw new ConfigChangeError(401, 'Not authenticated');
  if (agentApiLevel(scope.run.pipelineSnapshot) < 2) {
    throw new ConfigChangeError(403, 'Настройки компании доступны только пайплайну с agentApi: "director"');
  }
  const ownRoleKeys = (scope.run.pipelineSnapshot?.stages ?? []).map((stage) => stage.agentRoleKey).filter(Boolean) as string[];
  return {
    projectId: scope.projectId,
    runId: scope.run.id,
    taskId: scope.run.taskId,
    actor: `agent:${ownRoleKeys.join('+') || 'run'}`,
    ownRoleKeys,
    ownSpecId: scope.run.pipelineSpecId ?? null,
  };
}

function body(req: Request): Record<string, unknown> {
  const value = req.body;
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function comment(req: Request): string | undefined {
  const value = body(req).comment;
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** The body of a proposal names its change the same way the direct endpoints do. */
function proposalRequest(payload: Record<string, unknown>): ChangeRequest {
  const entity = payload.entity as ConfigEntity;
  const operation = payload.operation as ConfigOperation;
  if (!['role', 'pipelineSpec', 'workflow'].includes(entity)) throw new ConfigChangeError(400, 'entity: role | pipelineSpec | workflow');
  if (!['create', 'update', 'activate', 'deactivate', 'delete'].includes(operation)) {
    throw new ConfigChangeError(400, 'operation: create | update | activate | deactivate | delete');
  }
  return {
    entity,
    operation,
    id: typeof payload.id === 'string' ? payload.id : undefined,
    values: payload.values && typeof payload.values === 'object' ? payload.values as Record<string, unknown> : undefined,
    spec: payload.spec && typeof payload.spec === 'object' ? payload.spec as Record<string, unknown> : undefined,
    name: typeof payload.name === 'string' ? payload.name : undefined,
  };
}

export function mountDirectorRoutes(router: Router): void {
  /** Pipeline spec JSON schema and the workflow node palette — what a valid write looks like. */
  router.get('/config/schemas', wrap(async (req, res) => {
    caller(req);
    const describe: unknown = await (await ConfigChangeService.workflows()).describe().catch((): null => null);
    res.json({ pipelineSpec: { schema: pipelineSpecSchema, rules: PIPELINE_SPEC_RULES }, workflow: describe });
  }));

  router.get('/roles', wrap(async (req, res) => {
    const { projectId } = caller(req);
    const roles = await AgentRole.findAll({ where: { projectId }, order: [['key', 'ASC']] });
    res.json({
      items: roles.map((role) => ({
        id: role.id, key: role.key, title: role.title, model: role.model,
        promptLength: role.systemPrompt?.length ?? 0, updatedAt: role.updatedAt,
      })),
    });
  }));

  router.get('/roles/:id', wrap(async (req, res) => {
    const { projectId } = caller(req);
    const role = await AgentRole.findByPk(String(req.params.id));
    if (!role || role.projectId !== projectId) throw new ConfigChangeError(404, 'Роль не найдена');
    res.json(role.toJSON());
  }));

  router.post('/roles', wrap(async (req, res) => {
    const result = await ConfigChangeService.apply(caller(req), { entity: 'role', operation: 'create', values: body(req) }, comment(req));
    res.status(201).json({ revisionId: result.revision.id, role: result.record });
  }));

  router.patch('/roles/:id', wrap(async (req, res) => {
    const result = await ConfigChangeService.apply(caller(req), { entity: 'role', operation: 'update', id: String(req.params.id), values: body(req) }, comment(req));
    res.json({ revisionId: result.revision.id, role: result.record });
  }));

  router.get('/pipeline-specs', wrap(async (req, res) => {
    const { projectId } = caller(req);
    const specs = await PipelineSpec.findAll({ where: { projectId }, order: [['name', 'ASC']] });
    res.json({
      items: specs.map((spec) => ({
        id: spec.id, name: spec.name, matchTags: spec.matchTags, isDefault: spec.isDefault, isActive: spec.isActive,
        roles: (spec.spec?.stages ?? []).map((stage) => stage.agentRoleKey),
        finalAction: spec.spec?.finalAction?.type ?? null,
      })),
    });
  }));

  router.get('/pipeline-specs/:id', wrap(async (req, res) => {
    const { projectId } = caller(req);
    const spec = await PipelineSpec.findByPk(String(req.params.id));
    if (!spec || spec.projectId !== projectId) throw new ConfigChangeError(404, 'Пайплайн не найден');
    res.json(spec.toJSON());
  }));

  router.post('/pipeline-specs', wrap(async (req, res) => {
    const result = await ConfigChangeService.apply(caller(req), { entity: 'pipelineSpec', operation: 'create', values: body(req) }, comment(req));
    res.status(201).json({ revisionId: result.revision.id, pipelineSpec: result.record });
  }));

  router.patch('/pipeline-specs/:id', wrap(async (req, res) => {
    const result = await ConfigChangeService.apply(caller(req), { entity: 'pipelineSpec', operation: 'update', id: String(req.params.id), values: body(req) }, comment(req));
    res.json({ revisionId: result.revision.id, pipelineSpec: result.record });
  }));

  router.get('/workflows', wrap(async (req, res) => {
    const { projectId } = caller(req);
    res.json({ items: await (await ConfigChangeService.workflows()).list(projectId) });
  }));

  router.get('/workflows/:id', wrap(async (req, res) => {
    const { projectId } = caller(req);
    const spec = await (await ConfigChangeService.workflows()).get(String(req.params.id));
    if (!spec || spec.entity?.id !== projectId) throw new ConfigChangeError(404, 'Процесс не найден');
    res.json(spec);
  }));

  router.post('/workflows', wrap(async (req, res) => {
    const payload = body(req);
    const result = await ConfigChangeService.apply(caller(req), { entity: 'workflow', operation: 'create', name: typeof payload.name === 'string' ? payload.name : '' }, comment(req));
    res.status(201).json({ revisionId: result.revision.id, workflow: result.record });
  }));

  /** Replaces the whole graph: send nodes and edges (and active, name if they change). */
  router.put('/workflows/:id', wrap(async (req, res) => {
    const payload = body(req);
    const spec = (payload.spec && typeof payload.spec === 'object' ? payload.spec : payload) as Record<string, unknown>;
    const result = await ConfigChangeService.apply(caller(req), { entity: 'workflow', operation: 'update', id: String(req.params.id), spec }, comment(req));
    res.json({ revisionId: result.revision.id, workflow: result.record });
  }));

  router.post('/workflows/:id/:action(activate|deactivate)', wrap(async (req, res) => {
    const operation = String(req.params.action) as ConfigOperation;
    const result = await ConfigChangeService.apply(caller(req), { entity: 'workflow', operation, id: String(req.params.id) }, comment(req));
    res.json({ revisionId: result.revision.id, workflow: result.record });
  }));

  /** Subscription windows and the stop threshold — read only; the threshold is the board's. */
  router.get('/capacity', wrap(async (req, res) => {
    caller(req);
    const subscriptions = await AgentHarnessSubscription.findAll();
    res.json({
      items: subscriptions.map((sub) => ({
        name: sub.name, provider: sub.provider, stopPolicy: sub.stopPolicy,
        windows: sub.windows, exhaustedUntil: sub.exhaustedUntil, exhaustedReason: sub.exhaustedReason,
      })),
    });
  }));

  router.get('/config/revisions', wrap(async (req, res) => {
    const { projectId } = caller(req);
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 200);
    const where: Record<string, unknown> = { projectId };
    if (typeof req.query.status === 'string' && req.query.status) where.status = req.query.status;
    const rows = await AgentConfigRevision.findAll({ where, order: [['createdAt', 'DESC']], limit });
    res.json({
      items: rows.map((row) => ({
        id: row.id, entity: row.entity, entityId: row.entityId, operation: row.operation, status: row.status,
        actor: row.actor, runId: row.runId, reasons: row.reasons, comment: row.comment,
        proposalTaskId: row.proposalTaskId, createdAt: row.createdAt,
      })),
    });
  }));

  router.get('/config/revisions/:id', wrap(async (req, res) => {
    const { projectId } = caller(req);
    const row = await AgentConfigRevision.findByPk(String(req.params.id));
    if (!row || row.projectId !== projectId) throw new ConfigChangeError(404, 'Ревизия не найдена');
    res.json(row.toJSON());
  }));

  router.post('/config/revisions/:id/rollback', wrap(async (req, res) => {
    const result = await ConfigChangeService.rollback(caller(req), String(req.params.id));
    res.json({ revisionId: result.revision.id, record: result.record });
  }));

  /**
   * File a change for the board: `{entity, operation, id?, values?, spec?, name?, reason}`. Becomes
   * a board:decision task; approving it applies the change as stored.
   */
  router.post('/config/proposals', wrap(async (req, res) => {
    const payload = body(req);
    const result = await ConfigChangeService.propose(caller(req), proposalRequest(payload), String(payload.reason ?? ''));
    res.status(201).json({ revisionId: result.revision.id, reasons: result.revision.reasons, task: result.task });
  }));
}
