import type { IMcpTool } from '@nodeknit/app-mcp';
import { AgentTask } from '../models/AgentTask';
import { normalizeRunOverride } from '../lib/harnessCatalog';
import { HarnessPolicyService } from '../services/HarnessPolicyService';
import { isWorkspaceSource, orderedStages, resolveSpecById, resolveSpecForTask } from '../services/PipelineSpecResolver';

/**
 * A dry run of the harness choice: what each stage of a task's pipeline would be launched under if
 * it were queued now. It reads the same policy, role variants and capacity the queue does and
 * changes nothing — the way to check a policy before relying on it, and to see why a run went where
 * it went (the run log prints the same line when the run is queued).
 */

type Params = Record<string, unknown>;

function objectParams(params: unknown): Params {
  return params !== null && typeof params === 'object' && !Array.isArray(params) ? params as Params : {};
}

function stringParam(params: Params, name: string): string | undefined {
  const value = params[name];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

const harnessPlanTool: IMcpTool = {
  name: 'agentiz.harnessPlan', group: 'agentiz',
  shortDescription: 'Dry run: which harness (Claude, Codex, Antigravity, …) each stage of a task would run under now, and why.',
  description: 'For taskId, resolves the pipeline the task would run (or specId) and prints, per stage, the harness the project\'s harnessPolicy, the task\'s engine:<key> tag, the stage\'s harness and the role\'s config.harnesses would give right now — with the selector that won, the reason, the harnesses the role supports, and the capacity view (gated / used percent per window) the decision was based on. Optional harness previews a launch parameter. Read-only: nothing is queued.',
  mode: 'protected',
  inputSchema: {
    type: 'object',
    required: ['taskId'],
    properties: {
      taskId: { type: 'string' },
      specId: { type: 'string', description: 'Preview this pipeline instead of the one the task\'s tags resolve to.' },
      harness: { type: 'string', description: 'Preview a run launched with this harness parameter.' },
    },
  },
  async handler(params) {
    const payload = objectParams(params);
    const taskId = stringParam(payload, 'taskId');
    if (!taskId) throw new Error('taskId:string is required');
    const task = await AgentTask.findByPk(taskId);
    if (!task) throw new Error(`AgentTask ${taskId} not found`);
    const specId = stringParam(payload, 'specId');
    const spec = specId ? await resolveSpecById(task, specId) : await resolveSpecForTask(task);
    const stages = orderedStages(spec.spec);
    const source = spec.spec.source;
    const plan = await HarnessPolicyService.plan({
      projectId: task.projectId,
      taskTags: task.tags ?? [],
      stages,
      workerId: isWorkspaceSource(source) ? source!.workspace.workerId : null,
      override: normalizeRunOverride({ harness: payload.harness }),
    });
    return {
      pipeline: { id: spec.id, name: spec.name },
      policy: plan.policy ? { enabled: plan.policy.enabled, rules: plan.policy.rules?.length ?? 0, hasDefault: plan.policy.default !== undefined } : null,
      capacity: plan.capacity,
      variables: plan.variables,
      stages: plan.stages.map((stage, index) => ({
        order: stages[index].order,
        stageRole: stages[index].role,
        agentRoleKey: stage.agentRoleKey,
        harness: stage.harness,
        source: stage.source,
        reason: stage.reason,
        supported: stage.supported,
        command: stage.acpCommand ?? 'config.acpCommand роли',
        model: stage.variant?.model ?? stages[index].model ?? null,
      })),
    };
  },
};

export const agentizHarnessMcpTools: IMcpTool[] = [harnessPlanTool];
