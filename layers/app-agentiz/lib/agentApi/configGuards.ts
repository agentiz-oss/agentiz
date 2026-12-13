import { isDeepStrictEqual } from 'util';
import type { PipelineSpecDef } from '../../types/agentiz';
import { agentApiLevel } from './level';

/**
 * What a director may change in its own project without the board.
 *
 * Every guard returns the reasons a change needs the board — an empty list means "apply it". They
 * are pure on purpose: the same rules decide a direct write (refused with 403 board_required), a
 * rollback, and what a proposal tells the board it is about to approve. Reasons are in Russian:
 * the director reads them and the board reads them again in the proposal.
 *
 * The rule of thumb behind them: inside the project — roles' texts, stages, routing, schedules,
 * the shape of a flow — is the director's; anything that reaches outside the project or widens
 * what an agent can touch (directories, commits and pushes, scripts, tokens, tools, the board's own
 * gates, outbound notifications, the expensive model) is the board's.
 */

export interface GuardContext {
  projectId: string;
  /** Role keys of the calling run's own stages: the director never edits itself. */
  ownRoleKeys: string[];
  /** The calling run's pipeline spec. */
  ownSpecId: string | null;
}

export interface RoleShape {
  key: string;
  title?: string | null;
  systemPrompt?: string | null;
  model?: string | null;
  allowedTools?: string[] | null;
  config?: Record<string, unknown> | null;
}

export interface PipelineShape {
  id?: string;
  spec: PipelineSpecDef;
}

export interface WorkflowNodeShape {
  id: string;
  type: string;
  config?: Record<string, unknown> | null;
}

export interface WorkflowShape {
  active?: boolean;
  nodes: WorkflowNodeShape[];
  edges?: unknown[];
}

/** Models a director may pick alone; anything else (opus, unknown) costs more and is the board's. */
const CHEAP_MODEL = /(sonnet|haiku)/i;

/**
 * Workflow node types a director may add, change and remove. Everything else — approvals (the
 * board's gate), notifications (they reach people), repository triggers (they watch code outside
 * the project's own tasks) and any type not listed here, including ones registered later — must
 * stay exactly as it is.
 */
export const DIRECTOR_NODE_TYPES = new Set([
  'trigger.cron',
  'agentiz.task.trigger',
  'agentiz.task.match',
  'agentiz.task.run',
  'agentiz.pipeline',
  'agentiz.task.status',
  'agentiz.task.comment',
  'agentiz.tasks.query',
  'agentiz.task.create',
  'agentiz.task.next',
  'agentiz.tasks.open',
]);

/** Node types whose presence makes a workflow the board's to switch off or delete. */
const BOARD_GATE_TYPES = new Set(['agentiz.approval']);

/** Triggers without a projectId listen to every project — never allowed for a director. */
const PROJECT_REQUIRED_TYPES = new Set(['agentiz.task.trigger']);

/** Treat absent and undefined alike, and JSON columns read back from either dialect alike. */
function norm(value: unknown): unknown {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

function same(a: unknown, b: unknown): boolean {
  return isDeepStrictEqual(norm(a), norm(b));
}

export function roleGuard(ctx: GuardContext, before: RoleShape | null, after: RoleShape): string[] {
  const reasons: string[] = [];
  if (before && ctx.ownRoleKeys.includes(before.key)) reasons.push(`роль «${before.key}» — это сам директор`);
  if (!before && ctx.ownRoleKeys.includes(after.key)) reasons.push(`ключ «${after.key}» занят ролью директора`);
  if (before && before.key !== after.key) reasons.push('смена ключа роли (на него ссылаются пайплайны)');
  const modelChanged = before ? !same(before.model, after.model) : Boolean(after.model);
  if (modelChanged && after.model && !CHEAP_MODEL.test(after.model)) {
    reasons.push(`модель «${after.model}»: сам директор выбирает только sonnet или haiku`);
  }
  if (!same(before?.allowedTools ?? null, after.allowedTools ?? null)) reasons.push('список разрешённых инструментов роли');
  if (!same(before?.config ?? null, after.config ?? null)) reasons.push('служебные настройки роли (config)');
  return reasons;
}

/**
 * `existing` = the project's other specs: a new pipeline may reuse a directory, a commit target or
 * hooks that some spec of the project already has (the board granted those once), never a new one.
 */
export function pipelineGuard(
  ctx: GuardContext,
  before: PipelineShape | null,
  after: PipelineShape,
  existing: PipelineSpecDef[],
): string[] {
  const reasons: string[] = [];
  const spec = after.spec;
  const old = before?.spec ?? null;

  if (before?.id && before.id === ctx.ownSpecId) reasons.push('это пайплайн самого директора');
  const stageRoles = (spec.stages ?? []).map((stage) => stage.agentRoleKey).filter(Boolean) as string[];
  const ownInStages = stageRoles.filter((key) => ctx.ownRoleKeys.includes(key));
  if (ownInStages.length) reasons.push(`в стадиях роль директора: ${ownInStages.join(', ')}`);

  if (agentApiLevel(spec) > agentApiLevel(old)) reasons.push('включение или расширение Agent API (agentApi)');

  const sourceOk = old
    ? same(old.source, spec.source)
    : !spec.source || existing.some((other) => same(other.source, spec.source));
  if (!sourceOk) reasons.push('рабочая папка или репозиторий (source)');

  const weakFinal = ['comment_only', 'none'].includes(String(spec.finalAction?.type));
  const finalOk = weakFinal
    || (old ? same(old.finalAction, spec.finalAction)
      : existing.some((other) => same(other.finalAction, spec.finalAction) && same(other.source, spec.source)));
  if (!finalOk) reasons.push('финальное действие: коммит, пуш, PR или утверждение человеком (finalAction)');

  const hooksOk = old
    ? same(old.hooks, spec.hooks)
    : !spec.hooks || existing.some((other) => same(other.hooks, spec.hooks));
  if (!hooksOk) reasons.push('скрипты до и после стадий (hooks)');

  const knownRuntimes = [...existing, ...(old ? [old] : [])].flatMap((other) => (other.stages ?? []).map((stage) => stage.runtime));
  const newRuntime = (spec.stages ?? []).find((stage) => !knownRuntimes.some((runtime) => same(runtime, stage.runtime)));
  if (newRuntime) reasons.push(`среда выполнения стадии «${newRuntime.role}» (runtime) — такой нет в проекте`);

  // Which harness a stage runs under is which subscription pays for it — the same kind of choice as
  // an expensive model, so a pinned harness is the board's. Compared per stage position, so a
  // pipeline that already pinned one keeps it through unrelated edits.
  const pinned = new Map((old?.stages ?? []).map((stage) => [stage.order, stage.harness ?? null]));
  const repinned = (spec.stages ?? []).filter((stage) => (stage.harness ?? null) !== (pinned.get(stage.order) ?? null));
  if (repinned.length) reasons.push(`харнесс стадии «${repinned[0].role}» (harness) — это выбор подписки`);
  return reasons;
}

export function workflowGuard(
  ctx: GuardContext,
  before: WorkflowShape | null,
  after: WorkflowShape,
  ownSpecIds: Set<string>,
): string[] {
  const reasons: string[] = [];
  const previous = new Map((before?.nodes ?? []).map((node) => [node.id, node]));
  const next = new Map(after.nodes.map((node) => [node.id, node]));

  for (const node of after.nodes) {
    const config = (node.config ?? {}) as Record<string, unknown>;
    if (!DIRECTOR_NODE_TYPES.has(node.type)) {
      const old = previous.get(node.id);
      if (!old || old.type !== node.type || !same(old.config, node.config)) {
        reasons.push(`узел «${node.id}» (${node.type}) добавляется или меняется только через совет`);
      }
      continue;
    }
    const projectId = typeof config.projectId === 'string' ? config.projectId.trim() : '';
    if (projectId && projectId !== ctx.projectId) reasons.push(`узел «${node.id}» смотрит в другой проект`);
    if (!projectId && PROJECT_REQUIRED_TYPES.has(node.type)) {
      reasons.push(`триггер «${node.id}» без projectId слушает все проекты — укажи свой проект`);
    }
    if (node.type === 'agentiz.pipeline' && typeof config.specId === 'string' && config.specId && !ownSpecIds.has(config.specId)) {
      reasons.push(`узел «${node.id}» запускает пайплайн не из этого проекта`);
    }
  }
  for (const [id, node] of previous) {
    if (!DIRECTOR_NODE_TYPES.has(node.type) && !next.has(id)) {
      reasons.push(`удаление узла «${id}» (${node.type})`);
    }
  }
  const gated = (before?.nodes ?? []).some((node) => BOARD_GATE_TYPES.has(node.type));
  if (before?.active && after.active === false && gated) reasons.push('выключение процесса, в котором решает совет');
  return reasons;
}

/** Deletions are always the board's: a role, a pipeline or a flow is history other things point at. */
export function deleteGuard(entity: string): string[] {
  return [`удаление (${entity}) — только через совет`];
}
