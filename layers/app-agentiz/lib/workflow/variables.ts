import { AgentWorkflowSpec } from '../../models/AgentWorkflowSpec';
import { AgentWorkflowVariable, type WorkflowVariableAction, type WorkflowVariableType } from '../../models/AgentWorkflowVariable';
import { AGENTIZ_WORKFLOW_PROVIDER_ID } from './specProvider';
import { workflowEngine } from './engineBridge';

/**
 * Workflow variables: knobs of a project's flows that a graph reads as `{{vars.<key>}}`.
 *
 * Long form: docs/guides/workflow-variables.md. Three rules hold the mechanism together:
 *
 * - **Resolved by the engine, never stored.** `resolveNodeConfig` runs right before a node executes
 *   and when a trigger is bound (`WorkflowHost.resolveConfig`), so the graph keeps the reference and
 *   the canvas never sees a value baked over it. A config with no `{{vars.` costs nothing.
 * - **A whole-string reference keeps its type.** `"{{vars.quietMinutes}}"` becomes the number 10,
 *   because nodes read `Number(config.quietMinutes)` and a template that rendered "10" would also
 *   work but a boolean would not. An unknown variable there removes the key, so the node falls back
 *   to its own default rather than to `NaN`. Inside a longer text the value is substituted as text
 *   and an unknown one becomes empty — the same convention as `{{payload.…}}`.
 * - **A write wakes the triggers.** A cron interval read from a variable is fixed at bind time, so
 *   every write calls `engine.configChanged()`, which rebinds.
 */

const KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const WHOLE = /^\{\{\s*vars\.([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}$/;
const INLINE = /\{\{\s*vars\.([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g;
const TYPES: WorkflowVariableType[] = ['number', 'text', 'boolean', 'action'];

export interface WorkflowVariableView {
  key: string;
  type: WorkflowVariableType;
  value: unknown;
  label: string;
  description: string | null;
  min: number | null;
  max: number | null;
  agentWritable: boolean;
  updatedBy: string | null;
  updatedAt: Date;
}

export function variableView(row: AgentWorkflowVariable): WorkflowVariableView {
  return {
    key: row.key,
    type: row.type,
    value: row.value,
    label: row.label,
    description: row.description ?? null,
    min: row.min ?? null,
    max: row.max ?? null,
    agentWritable: row.agentWritable,
    updatedBy: row.updatedBy ?? null,
    updatedAt: row.updatedAt,
  };
}

export async function listVariables(projectId: string): Promise<WorkflowVariableView[]> {
  const rows = await AgentWorkflowVariable.findAll({ where: { projectId }, order: [['key', 'ASC']] });
  return rows.map(variableView);
}

function substitute(value: unknown, vars: Map<string, unknown>): { keep: boolean; value: unknown } {
  if (typeof value === 'string') {
    const whole = WHOLE.exec(value.trim());
    if (whole) {
      return vars.has(whole[1]) ? { keep: true, value: vars.get(whole[1]) } : { keep: false, value: undefined };
    }
    if (!value.includes('vars.')) return { keep: true, value };
    return {
      keep: true,
      value: value.replace(INLINE, (_match, key: string) => {
        const found = vars.get(key);
        if (found === undefined || found === null) return '';
        return typeof found === 'object' ? JSON.stringify(found) : String(found);
      }),
    };
  }
  if (Array.isArray(value)) {
    return { keep: true, value: value.map((item) => substitute(item, vars)).filter((item) => item.keep).map((item) => item.value) };
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const resolved = substitute(item, vars);
      if (resolved.keep) out[key] = resolved.value;
    }
    return { keep: true, value: out };
  }
  return { keep: true, value };
}

/** A node's config with every `{{vars.…}}` of its flow's project resolved. Pure; exported for tests. */
export function applyVariables(config: Record<string, unknown>, vars: Map<string, unknown>): Record<string, unknown> {
  return substitute(config, vars).value as Record<string, unknown>;
}

/** `WorkflowHost.resolveConfig` for Agentiz flows. Never throws: the stored config is the fallback. */
export async function resolveNodeConfig(spec: { id: string; providerId?: string }, config: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (spec.providerId && spec.providerId !== AGENTIZ_WORKFLOW_PROVIDER_ID) return config;
  if (!JSON.stringify(config ?? {}).includes('vars.')) return config;
  const row = await AgentWorkflowSpec.findByPk(spec.id, { attributes: ['id', 'projectId'] });
  if (!row?.projectId) return config;
  const rows = await AgentWorkflowVariable.findAll({ where: { projectId: row.projectId } });
  return applyVariables(config, new Map(rows.filter((item) => item.type !== 'action').map((item) => [item.key, item.value])));
}

/** Coerces a written value to the variable's type and bounds, or explains why it cannot. */
export function coerceValue(row: Pick<AgentWorkflowVariable, 'type' | 'min' | 'max' | 'key'>, raw: unknown): unknown {
  if (row.type === 'number') {
    const value = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim().replace(',', '.'));
    if (!Number.isFinite(value)) throw new Error(`«${row.key}» — число, а пришло ${JSON.stringify(raw)}`);
    if (row.min !== null && row.min !== undefined && value < row.min) throw new Error(`«${row.key}» не меньше ${row.min}, а пришло ${value}`);
    if (row.max !== null && row.max !== undefined && value > row.max) throw new Error(`«${row.key}» не больше ${row.max}, а пришло ${value}`);
    return value;
  }
  if (row.type === 'boolean') {
    if (typeof raw === 'boolean') return raw;
    const text = String(raw ?? '').trim().toLowerCase();
    if (['true', '1', 'да', 'yes', 'on', 'вкл'].includes(text)) return true;
    if (['false', '0', 'нет', 'no', 'off', 'выкл'].includes(text)) return false;
    throw new Error(`«${row.key}» — да/нет, а пришло ${JSON.stringify(raw)}`);
  }
  if (row.type === 'text') {
    const value = String(raw ?? '');
    if (value.length > 2000) throw new Error(`«${row.key}» длиннее 2000 символов`);
    return value;
  }
  throw new Error(`«${row.key}» — действие: его запускают, а не меняют`);
}

function wakeTriggers(): void {
  // Variables can feed a trigger's config (a cron interval), which is read at bind time only.
  workflowEngine()?.configChanged?.();
}

export interface VariableDefinition {
  key: string;
  type: WorkflowVariableType;
  value?: unknown;
  label?: string;
  description?: string | null;
  min?: number | null;
  max?: number | null;
  agentWritable?: boolean;
}

async function checkAction(projectId: string, value: unknown): Promise<WorkflowVariableAction> {
  const action = value as Partial<WorkflowVariableAction> | null;
  if (!action || typeof action.specId !== 'string' || typeof action.nodeId !== 'string') {
    throw new Error('действие задаётся как {specId, nodeId} — триггер процесса этого проекта');
  }
  const spec = await AgentWorkflowSpec.findByPk(action.specId);
  if (!spec || spec.projectId !== projectId) throw new Error(`процесс ${action.specId} не принадлежит этому проекту`);
  const nodes = (spec.spec?.nodes ?? []) as Array<{ id?: string }>;
  if (!nodes.some((node) => node.id === action.nodeId)) throw new Error(`в процессе ${action.specId} нет узла «${action.nodeId}»`);
  return { specId: action.specId, nodeId: action.nodeId };
}

/** Creates or redefines one variable — the administrator's verb (MCP), not an agent's. */
export async function defineVariable(projectId: string, def: VariableDefinition, actor: string): Promise<WorkflowVariableView> {
  if (!KEY.test(def.key ?? '')) throw new Error('key: латиница, цифры и _, с буквы, до 64 символов');
  if (!TYPES.includes(def.type)) throw new Error(`type: одно из ${TYPES.join(', ')}`);
  const existing = await AgentWorkflowVariable.findOne({ where: { projectId, key: def.key } });
  const shape = {
    type: def.type,
    key: def.key,
    min: def.min ?? (existing?.type === def.type ? existing.min : null) ?? null,
    max: def.max ?? (existing?.type === def.type ? existing.max : null) ?? null,
  };
  const rawValue = def.value !== undefined ? def.value : existing?.type === def.type ? existing.value : undefined;
  let value: unknown = null;
  if (def.type === 'action') value = await checkAction(projectId, rawValue);
  else if (rawValue !== undefined && rawValue !== null) value = coerceValue(shape as AgentWorkflowVariable, rawValue);
  const fields = {
    type: def.type,
    value,
    label: def.label ?? existing?.label ?? '',
    description: def.description !== undefined ? def.description : existing?.description ?? null,
    min: shape.min,
    max: shape.max,
    agentWritable: def.agentWritable ?? existing?.agentWritable ?? true,
    updatedBy: actor,
  };
  const row = existing
    ? await existing.update(fields)
    : await AgentWorkflowVariable.create({ projectId, key: def.key, ...fields });
  wakeTriggers();
  return variableView(row);
}

/**
 * Writes a value. `byAgent` enforces `agentWritable` — the bound an administrator set for what a
 * run's agent may turn by itself. Answers the previous value too, so a caller can say "было → стало".
 */
export async function setVariable(
  projectId: string,
  key: string,
  raw: unknown,
  actor: string,
  options: { byAgent?: boolean } = {},
): Promise<{ variable: WorkflowVariableView; previous: unknown }> {
  const row = await AgentWorkflowVariable.findOne({ where: { projectId, key } });
  if (!row) throw new Error(`переменной «${key}» нет в этом проекте`);
  if (options.byAgent && !row.agentWritable) throw new Error(`переменную «${key}» агенту менять нельзя`);
  const previous = row.value;
  const value = row.type === 'action' ? await checkAction(projectId, raw) : coerceValue(row, raw);
  if (row.type === 'action' && options.byAgent) throw new Error(`«${key}» — действие: агент его запускает, но не перенацеливает`);
  await row.update({ value, updatedBy: actor });
  wakeTriggers();
  return { variable: variableView(row), previous };
}

export async function deleteVariable(projectId: string, key: string): Promise<boolean> {
  const removed = await AgentWorkflowVariable.destroy({ where: { projectId, key } });
  if (removed) wakeTriggers();
  return removed > 0;
}

/**
 * Fires the trigger an `action` variable names, with `payload` as the starting msg's payload. The
 * branch then does whatever it does — the point of naming it in a variable is that the person who
 * set it up decided which branch may be started this way.
 */
export async function runAction(
  projectId: string,
  key: string,
  options: { byAgent?: boolean; payload?: Record<string, unknown> } = {},
): Promise<{ workflowRunId: string; specId: string; nodeId: string }> {
  const row = await AgentWorkflowVariable.findOne({ where: { projectId, key } });
  if (!row) throw new Error(`переменной «${key}» нет в этом проекте`);
  if (row.type !== 'action') throw new Error(`«${key}» — не действие`);
  if (options.byAgent && !row.agentWritable) throw new Error(`действие «${key}» агенту запускать нельзя`);
  const action = await checkAction(projectId, row.value);
  const engine = workflowEngine();
  if (!engine) throw new Error('движок процессов не запущен');
  const spec = await engine.getSpec(AGENTIZ_WORKFLOW_PROVIDER_ID, action.specId);
  const node = spec?.nodes.find((item) => item.id === action.nodeId);
  if (!spec || !node || engine.registry.get(node.type)?.kind !== 'trigger') {
    throw new Error(`«${key}» указывает не на триггер`);
  }
  const run = await engine.start(AGENTIZ_WORKFLOW_PROVIDER_ID, action.specId, {
    trigger: action.nodeId,
    msg: { payload: { projectId, firedBy: key, ...(options.payload ?? {}) } },
  });
  return { workflowRunId: run.id, specId: action.specId, nodeId: action.nodeId };
}
