import type { WorkflowSpec } from '@nodeknit/app-workflow';
import { AgentConfigRevision, type ConfigEntity, type ConfigOperation } from '../models/AgentConfigRevision';
import { AgentApprovalRequest } from '../models/AgentApprovalRequest';
import { AgentRole } from '../models/AgentRole';
import { AgentTask } from '../models/AgentTask';
import { PipelineSpec } from '../models/PipelineSpec';
import type { PipelineSpecDef } from '../types/agentiz';
import {
  deleteGuard,
  pipelineGuard,
  roleGuard,
  workflowGuard,
  type GuardContext,
  type RoleShape,
  type WorkflowShape,
} from '../lib/agentApi/configGuards';
import { AgentTaskService } from './AgentTaskService';

/**
 * Configuration changes of one project — roles, pipeline specs, workflows — made by its director
 * through the Agent API, or proposed there and applied once the board approves.
 *
 * Every applied change leaves an AgentConfigRevision (before/after, run, actor) and a `system`
 * comment in the task of the run that made it — `system`, so the comment itself never fires a
 * "commented" workflow trigger. A change the guards refuse throws BoardRequiredError; the director
 * then files the very same body as a proposal, which becomes a `board:decision` task tagged
 * `config-proposal:<revisionId>`, and ApprovalService.decide calls onApprovalDecided to apply it.
 */

export class ConfigChangeError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export class BoardRequiredError extends ConfigChangeError {
  constructor(public readonly reasons: string[]) {
    super(403, `Нужно решение совета: ${reasons.join('; ')}`);
  }
}

export const PROPOSAL_TAG_PREFIX = 'config-proposal:';
export const MAX_CONFIG_CHANGES_PER_RUN = Number(process.env.AGENTIZ_AGENT_API_MAX_CONFIG_CHANGES_PER_RUN ?? 10);

/** The slice of the workflow engine this service needs; swapped for a fake in tests. */
export interface WorkflowStore {
  list(projectId: string): Promise<Array<{ id: string; name?: string; active?: boolean }>>;
  get(id: string): Promise<WorkflowSpec | null>;
  create(name: string, projectId: string): Promise<WorkflowSpec>;
  save(spec: WorkflowSpec): Promise<WorkflowSpec>;
  remove(id: string): Promise<void>;
  describe(): Promise<unknown>;
}

const PROVIDER = 'agentiz';

async function engineStore(): Promise<WorkflowStore> {
  const { workflowAdminApi } = await import('../lib/workflow/engineBridge');
  const api = () => workflowAdminApi();
  return {
    async list(projectId) {
      return (await api().listSpecs()).filter((spec) => spec.entity?.id === projectId);
    },
    async get(id) {
      return (await api().getSpec(PROVIDER, id, 0))?.spec ?? null;
    },
    create(name, projectId) {
      return api().createSpec(PROVIDER, { name, entity: { model: 'AgentProject', id: projectId } });
    },
    async save(spec) {
      try {
        return await api().saveSpec(PROVIDER, spec);
      } catch (error) {
        const problems = (error as { problems?: Array<{ nodeId?: string; message: string }> }).problems;
        if (problems?.length) {
          throw new ConfigChangeError(400, `Граф процесса не прошёл проверку: ${problems.map((p) => (p.nodeId ? `[${p.nodeId}] ${p.message}` : p.message)).join('; ')}`);
        }
        throw error;
      }
    },
    remove(id) {
      return api().deleteSpec(PROVIDER, id);
    },
    describe() {
      return api().describe();
    },
  };
}

let storeOverride: WorkflowStore | null = null;

export interface ChangeRequest {
  entity: ConfigEntity;
  operation: ConfigOperation;
  /** Target record; absent for create. */
  id?: string;
  /** role / pipelineSpec fields. */
  values?: Record<string, unknown>;
  /** workflow: the whole graph for update, the name for create. */
  spec?: Record<string, unknown>;
  name?: string;
}

export interface Caller {
  projectId: string;
  runId: string | null;
  taskId: string | null;
  actor: string;
  ownRoleKeys: string[];
  ownSpecId: string | null;
}

/** Fields a role write may carry. A director's change to allowedTools/config is refused by the guard. */
const ROLE_FIELDS = ['key', 'title', 'systemPrompt', 'model', 'allowedTools', 'config'] as const;
const PIPELINE_FIELDS = ['name', 'matchTags', 'isDefault', 'isActive', 'spec'] as const;

function pick(values: Record<string, unknown> | undefined, fields: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values ?? {}).filter(([key]) => fields.includes(key)));
}

function roleView(role: AgentRole): Record<string, unknown> {
  return {
    id: role.id, key: role.key, title: role.title, systemPrompt: role.systemPrompt,
    model: role.model, allowedTools: role.allowedTools, config: role.config,
  };
}

function pipelineView(spec: PipelineSpec): Record<string, unknown> {
  return {
    id: spec.id, name: spec.name, matchTags: spec.matchTags, isDefault: spec.isDefault,
    isActive: spec.isActive, spec: spec.spec,
  };
}

function shortJson(value: unknown, max = 12_000): string {
  const text = JSON.stringify(value, null, 2) ?? 'null';
  return text.length > max ? `${text.slice(0, max)}\n… (обрезано, ${text.length - max} знаков)` : text;
}

/** Field-level summary of what changes, for the thread and the board. */
export function describeDiff(before: Record<string, unknown> | null, after: Record<string, unknown> | null): string {
  if (!before) return 'Новая запись.';
  if (!after) return 'Запись удаляется.';
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const changed = keys.filter((key) => JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null));
  return changed.length ? `Меняются поля: ${changed.join(', ')}.` : 'Изменений нет.';
}

export class ConfigChangeService {
  /** Tests only. */
  static useWorkflowStore(store: WorkflowStore | null): void {
    storeOverride = store;
  }

  static async workflows(): Promise<WorkflowStore> {
    return storeOverride ?? engineStore();
  }

  static guardContext(caller: Caller): GuardContext {
    return { projectId: caller.projectId, ownRoleKeys: caller.ownRoleKeys, ownSpecId: caller.ownSpecId };
  }

  static async countForRun(runId: string): Promise<number> {
    return AgentConfigRevision.count({ where: { runId } });
  }

  /**
   * Compute what the change would do. Returns the record before, the record after, the reasons
   * the board is needed, and a `commit` that performs the write. Nothing is written here.
   */
  static async plan(caller: Caller, request: ChangeRequest): Promise<{
    entityId: string | null;
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
    reasons: string[];
    commit: () => Promise<{ entityId: string; after: Record<string, unknown> | null }>;
  }> {
    const ctx = this.guardContext(caller);
    const { entity, operation } = request;

    if (entity === 'role') {
      if (operation === 'delete') {
        const role = await this.projectRole(caller.projectId, request.id);
        return {
          entityId: role.id, before: roleView(role), after: null,
          reasons: [...deleteGuard('роль'), ...roleGuard(ctx, role, role)].filter((r, i, a) => a.indexOf(r) === i),
          commit: async () => { await role.destroy(); return { entityId: role.id, after: null }; },
        };
      }
      const values = pick(request.values, ROLE_FIELDS);
      if (operation === 'create') {
        if (typeof values.key !== 'string' || !values.key.trim()) throw new ConfigChangeError(400, 'key обязателен');
        if (await AgentRole.findOne({ where: { projectId: caller.projectId, key: values.key } })) {
          throw new ConfigChangeError(409, `Роль с ключом «${values.key}» уже есть`);
        }
        const after = { title: values.key, ...values } as RoleShape & Record<string, unknown>;
        return {
          entityId: null, before: null, after, reasons: roleGuard(ctx, null, after),
          commit: async () => {
            const role = await AgentRole.create({ ...after, projectId: caller.projectId } as never);
            return { entityId: role.id, after: roleView(role) };
          },
        };
      }
      if (operation !== 'update' && operation !== 'rollback') throw new ConfigChangeError(400, `Операция ${operation} не для роли`);
      const role = await this.projectRole(caller.projectId, request.id);
      const before = roleView(role);
      const after = { ...before, ...values };
      return {
        entityId: role.id, before, after,
        reasons: roleGuard(ctx, before as unknown as RoleShape, after as unknown as RoleShape),
        commit: async () => {
          await role.update(pick(after, ROLE_FIELDS) as never);
          return { entityId: role.id, after: roleView(role) };
        },
      };
    }

    if (entity === 'pipelineSpec') {
      const all = await PipelineSpec.findAll({ where: { projectId: caller.projectId } });
      if (operation === 'delete') {
        const spec = this.projectSpec(all, request.id);
        return {
          entityId: spec.id, before: pipelineView(spec), after: null, reasons: deleteGuard('пайплайн'),
          commit: async () => { await spec.destroy(); return { entityId: spec.id, after: null }; },
        };
      }
      const values = pick(request.values, PIPELINE_FIELDS);
      if (operation === 'create') {
        if (!values.spec || typeof values.spec !== 'object') throw new ConfigChangeError(400, 'spec обязателен');
        if (typeof values.name !== 'string' || !values.name.trim()) throw new ConfigChangeError(400, 'name обязателен');
        const after: Record<string, unknown> = { isActive: true, isDefault: false, matchTags: [] as string[], ...values };
        return {
          entityId: null, before: null, after,
          reasons: pipelineGuard(ctx, null, { spec: after.spec as PipelineSpecDef }, all.map((s) => s.spec)),
          commit: async () => {
            const created = await PipelineSpec.create({ ...after, projectId: caller.projectId } as never);
            return { entityId: created.id, after: pipelineView(created) };
          },
        };
      }
      if (operation !== 'update' && operation !== 'rollback') throw new ConfigChangeError(400, `Операция ${operation} не для пайплайна`);
      const spec = this.projectSpec(all, request.id);
      const before = pipelineView(spec);
      const after = { ...before, ...values };
      const others = all.filter((s) => s.id !== spec.id).map((s) => s.spec);
      return {
        entityId: spec.id, before, after,
        reasons: pipelineGuard(ctx, { id: spec.id, spec: spec.spec }, { id: spec.id, spec: after.spec as PipelineSpecDef }, others),
        commit: async () => {
          await spec.update(pick(after, PIPELINE_FIELDS) as never);
          return { entityId: spec.id, after: pipelineView(spec) };
        },
      };
    }

    // workflow
    const store = await this.workflows();
    const ownSpecIds = new Set((await PipelineSpec.findAll({ where: { projectId: caller.projectId }, attributes: ['id'] })).map((s) => s.id));
    if (operation === 'create') {
      const name = (request.name ?? (request.spec?.name as string | undefined) ?? '').trim();
      if (!name) throw new ConfigChangeError(400, 'name обязателен');
      return {
        entityId: null, before: null, after: { name, active: false, nodes: [], edges: [] }, reasons: [],
        commit: async () => {
          const created = await store.create(name, caller.projectId);
          return { entityId: created.id, after: created as unknown as Record<string, unknown> };
        },
      };
    }
    const current = await this.projectWorkflow(store, caller.projectId, request.id);
    const before = current as unknown as Record<string, unknown>;
    if (operation === 'delete') {
      return {
        entityId: current.id, before, after: null, reasons: deleteGuard('процесс'),
        commit: async () => { await store.remove(current.id); return { entityId: current.id, after: null }; },
      };
    }
    let next: WorkflowSpec;
    if (operation === 'activate' || operation === 'deactivate') {
      next = { ...current, active: operation === 'activate' };
    } else if (operation === 'update' || operation === 'rollback') {
      const graph = request.spec ?? {};
      if (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
        throw new ConfigChangeError(400, 'spec.nodes[] и spec.edges[] обязательны — передаётся весь граф');
      }
      // The binding and identity are not the director's to change: they stay as stored.
      next = { ...current, ...graph, id: current.id, entity: current.entity } as WorkflowSpec;
    } else {
      throw new ConfigChangeError(400, `Операция ${operation} не для процесса`);
    }
    return {
      entityId: current.id, before, after: next as unknown as Record<string, unknown>,
      reasons: workflowGuard(ctx, current as unknown as WorkflowShape, next as unknown as WorkflowShape, ownSpecIds),
      commit: async () => {
        const saved = await store.save(next);
        return { entityId: saved.id, after: saved as unknown as Record<string, unknown> };
      },
    };
  }

  /** A director's direct write: guarded, recorded, announced in the run's task. */
  static async apply(caller: Caller, request: ChangeRequest, comment?: string): Promise<{ revision: AgentConfigRevision; record: Record<string, unknown> | null }> {
    await this.assertBudget(caller);
    const plan = await this.plan(caller, request);
    if (plan.reasons.length) throw new BoardRequiredError(plan.reasons);
    const result = await plan.commit();
    const revision = await AgentConfigRevision.create({
      projectId: caller.projectId, entity: request.entity, entityId: result.entityId,
      operation: request.operation, status: 'applied', before: plan.before, after: result.after,
      payload: null, reasons: null, comment: comment ?? null, runId: caller.runId,
      proposalTaskId: null, actor: caller.actor,
    });
    await this.announce(caller.taskId, revision);
    return { revision, record: result.after };
  }

  /** Put a whole revision's `before` back. A create cannot be rolled back here — that is a delete. */
  static async rollback(caller: Caller, revisionId: string): Promise<{ revision: AgentConfigRevision; record: Record<string, unknown> | null }> {
    const target = await AgentConfigRevision.findByPk(revisionId);
    if (!target || target.projectId !== caller.projectId) throw new ConfigChangeError(404, 'Ревизия не найдена');
    if (target.status !== 'applied') throw new ConfigChangeError(409, `Ревизия в статусе ${target.status}: откатывать нечего`);
    if (!target.before) throw new BoardRequiredError(['откат создания — это удаление, только через совет']);
    if (!target.entityId) throw new ConfigChangeError(409, 'У ревизии нет записи');
    const before = target.before;
    const request: ChangeRequest = target.entity === 'workflow'
      ? { entity: 'workflow', operation: 'rollback', id: target.entityId, spec: before }
      : { entity: target.entity, operation: 'rollback', id: target.entityId, values: before };
    return this.apply(caller, request, `Откат ревизии ${target.id}`);
  }

  /** File a change for the board. Allowed for anything, guarded or not; the guard's reasons go along. */
  static async propose(caller: Caller, request: ChangeRequest, reason: string): Promise<{ revision: AgentConfigRevision; task: Record<string, unknown> }> {
    if (!reason?.trim()) throw new ConfigChangeError(400, 'reason обязателен: совет должен понять, зачем это');
    await this.assertBudget(caller);
    const plan = await this.plan(caller, request);
    const revision = await AgentConfigRevision.create({
      projectId: caller.projectId, entity: request.entity, entityId: plan.entityId,
      operation: request.operation, status: 'proposed', before: plan.before, after: plan.after,
      payload: request as unknown as Record<string, unknown>, reasons: plan.reasons, comment: reason,
      runId: caller.runId, proposalTaskId: null, actor: caller.actor,
    });
    const label = (plan.before?.name ?? plan.before?.key ?? plan.after?.name ?? plan.after?.key ?? plan.entityId ?? '') as string;
    const description = [
      `Директор предлагает изменить настройки компании.`,
      '',
      `**Что:** ${request.entity} «${label}», операция ${request.operation}.`,
      `**Зачем:** ${reason.trim()}`,
      `**Почему нужен совет:** ${plan.reasons.length ? plan.reasons.join('; ') : 'директор решил согласовать сам'}`,
      `**Изменение:** ${describeDiff(plan.before, plan.after)}`,
      '',
      'Утверждение применит изменение автоматически; отказ — оставит всё как есть.',
      `Предложение: ${revision.id}`,
      '',
      '<details><summary>Было</summary>',
      '',
      '```json', shortJson(plan.before), '```',
      '</details>',
      '',
      '<details><summary>Станет</summary>',
      '',
      '```json', shortJson(plan.after), '```',
      '</details>',
    ].join('\n');
    const task = await AgentTaskService.create({
      projectId: caller.projectId,
      title: `Изменение настроек: ${request.entity} «${label}» — ${request.operation}`,
      description,
      tags: ['board:decision', `${PROPOSAL_TAG_PREFIX}${revision.id}`],
      createdBy: 'agent',
    }, { id: null, name: caller.actor });
    const taskId = String((task as { id: string }).id);
    await revision.update({ proposalTaskId: taskId });
    // The decision itself is opened here rather than left to a graph listening for the tag: a
    // proposal must reach the board whether or not the project keeps such a graph. Approving it
    // applies the change through onApprovalDecided, which reads the task's tag, not the graph.
    const { ApprovalService } = await import('./ApprovalService');
    await ApprovalService.request({
      projectId: caller.projectId,
      taskId,
      title: `Изменение настроек: ${request.entity} «${label}» — ${request.operation}`.slice(0, 250),
      category: 'Решения совета',
      askedBy: caller.actor,
      question: description,
      options: [
        { key: 'apply', label: 'Утвердить — применить изменение', recommended: true },
      ],
      answerKinds: ['text'],
      requestedByRunId: caller.runId,
    });
    return { revision, task };
  }

  /**
   * Called by ApprovalService.decide. Approving a `config-proposal:*` task applies the stored
   * request without the director's guards — the board is the authority they defer to.
   */
  static async onApprovalDecided(approval: AgentApprovalRequest): Promise<AgentConfigRevision | null> {
    if (!approval.taskId) return null;
    const task = await AgentTask.findByPk(approval.taskId);
    const tag = (task?.tags ?? []).find((t) => t.startsWith(PROPOSAL_TAG_PREFIX));
    if (!task || !tag) return null;
    const revision = await AgentConfigRevision.findByPk(tag.slice(PROPOSAL_TAG_PREFIX.length));
    if (!revision || revision.status !== 'proposed' || revision.projectId !== task.projectId) return null;

    if (approval.status !== 'approved') {
      await revision.update({ status: 'rejected' });
      await this.say(task.id, `Совет отклонил изменение настроек — ничего не применено.${approval.decisionComment ? `\n\n${approval.decisionComment}` : ''}`);
      return revision;
    }
    const caller: Caller = {
      projectId: task.projectId, runId: null, taskId: task.id, actor: 'board',
      ownRoleKeys: [], ownSpecId: null,
    };
    try {
      const plan = await this.plan(caller, revision.payload as unknown as ChangeRequest);
      const result = await plan.commit();
      await revision.update({ status: 'applied', before: plan.before, after: result.after, entityId: result.entityId });
      await this.announce(task.id, revision, 'Совет утвердил — изменение применено.');
    } catch (error) {
      await revision.update({ status: 'failed', comment: `${revision.comment ?? ''}\n\nОшибка применения: ${(error as Error).message}` });
      await this.say(task.id, `Совет утвердил, но применить не удалось: ${(error as Error).message}`);
    }
    return revision;
  }

  private static async assertBudget(caller: Caller): Promise<void> {
    if (!caller.runId) return;
    const used = await this.countForRun(caller.runId);
    if (used >= MAX_CONFIG_CHANGES_PER_RUN) {
      throw new ConfigChangeError(429, `За этот запуск уже ${used} изменений настроек (лимит ${MAX_CONFIG_CHANGES_PER_RUN}); остальное — в следующем запуске`);
    }
  }

  private static async announce(taskId: string | null, revision: AgentConfigRevision, prefix = 'Изменение настроек.'): Promise<void> {
    const label = (revision.after?.name ?? revision.after?.key ?? revision.before?.name ?? revision.before?.key ?? revision.entityId) as string;
    await this.say(taskId, [
      `${prefix} ${revision.entity} «${label}» — ${revision.operation} (ревизия ${revision.id}, автор ${revision.actor}).`,
      describeDiff(revision.before, revision.after),
      revision.comment ? `Комментарий: ${revision.comment}` : '',
      `Откат: POST /config/revisions/${revision.id}/rollback`,
    ].filter(Boolean).join('\n'));
  }

  private static async say(taskId: string | null, body: string): Promise<void> {
    if (!taskId) return;
    try {
      await AgentTaskService.addComment(taskId, { authorKind: 'system', authorName: 'config', body });
    } catch {
      // The change is made and recorded in the revision; a missing thread line must not undo it.
    }
  }

  private static async projectRole(projectId: string, id: string | undefined): Promise<AgentRole> {
    const role = id ? await AgentRole.findByPk(id) : null;
    if (!role || role.projectId !== projectId) throw new ConfigChangeError(404, 'Роль не найдена');
    return role;
  }

  private static projectSpec(all: PipelineSpec[], id: string | undefined): PipelineSpec {
    const spec = all.find((s) => s.id === id);
    if (!spec) throw new ConfigChangeError(404, 'Пайплайн не найден');
    return spec;
  }

  private static async projectWorkflow(store: WorkflowStore, projectId: string, id: string | undefined): Promise<WorkflowSpec> {
    const spec = id ? await store.get(id) : null;
    // Another project's flow answers like a missing one.
    if (!spec || spec.entity?.id !== projectId) throw new ConfigChangeError(404, 'Процесс не найден');
    return spec;
  }
}
