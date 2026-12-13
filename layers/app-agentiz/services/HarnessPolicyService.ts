/**
 * Chooses the harness of every stage of a run when the run is queued — the database half of
 * `lib/harnessPolicy.ts`.
 *
 * The pure module answers "given these roles, tags, policy and capacity, which harness?". This one
 * supplies the arguments: the project's policy, the roles' declared variants, and a view of how
 * much room each harness has right now. It reads the same bindings and subscriptions the claim gate
 * does (`AgentCapacityService.gatedHarnessKeys`), so a harness the policy calls "available" is one
 * the claim would actually hand to a worker.
 *
 * The decision is taken **at queue time**, not at claim time. A run's snapshot is built once and
 * carries the command each stage will launch, which keeps the worker ignorant of any policy — it
 * runs whatever `agent.config.acpCommand` says, exactly as before. A job that waits behind an
 * exhausted harness is queued again with a fresh snapshot when it is released (see
 * `AgentWorkerJobBuilder.enqueueRun`), which is the moment the policy gets another look at it.
 */
import { Op } from 'sequelize';
import { AgentHarnessSubscription } from '../models/AgentHarnessSubscription';
import { AgentProject } from '../models/AgentProject';
import { AgentRole } from '../models/AgentRole';
import { AgentWorker } from '../models/AgentWorker';
import { AgentWorkflowVariable } from '../models/AgentWorkflowVariable';
import { AgentWorkerHarness } from '../models/AgentWorkerHarness';
import {
  chooseStageHarness,
  coerceHarnessPolicy,
  roleHarnessSupport,
  validateHarnessPolicy,
  type HarnessCapacityView,
  type HarnessDecision,
  type RoleHarnessSupport,
} from '../lib/harnessPolicy';
import type {
  AgentReasoningLevel,
  AgentRunExecutorOverride,
  HarnessPolicy,
  PipelineStageDef,
  RoleHarnessVariant,
} from '../types/agentiz';

/** A stage's harness, resolved down to what the snapshot needs to launch it. */
export interface StageHarnessPlan extends HarnessDecision {
  stageIndex: number;
  agentRoleKey: string;
  /** The command to launch, or null = the role's own `config.acpCommand` is already right. */
  acpCommand: string[] | null;
  /** The variant that supplied `acpCommand`, if any. */
  variant: RoleHarnessVariant | null;
  /** The role's own harness — a stage's `model` is only valid while the stage runs under it. */
  legacyKey: string | null;
}

export interface HarnessPlanInput {
  projectId: string;
  taskTags: string[];
  stages: PipelineStageDef[];
  /** The worker that must run the job (a directory on it), or null = any active worker. */
  workerId: string | null;
  override: AgentRunExecutorOverride | null;
  now?: Date;
}

export interface HarnessPlan {
  policy: HarnessPolicy | null;
  capacity: HarnessCapacityView;
  /** The workflow variables a `use.variable` choice read — empty when the policy names none. */
  variables: Record<string, unknown>;
  stages: StageHarnessPlan[];
}

/** Used percent of a window, counting one that has already reset as empty — telemetry lags the reset. */
function effectiveUsed(window: { usedPercent?: number; resetsAt?: string | null }, now: Date): number {
  if (typeof window.usedPercent !== 'number') return 0;
  if (window.resetsAt && new Date(window.resetsAt).getTime() <= now.getTime()) return 0;
  return window.usedPercent;
}

export class HarnessPolicyService {
  /** The project's stored policy, or null. A stored document that no longer validates is ignored with a note, never fatal. */
  static async policyFor(projectId: string): Promise<{ policy: HarnessPolicy | null; problem: string | null }> {
    const project = await AgentProject.findByPk(projectId, { attributes: ['id', 'harnessPolicy'] });
    const raw = project?.harnessPolicy;
    if (raw === null || raw === undefined) return { policy: null, problem: null };
    try {
      return { policy: validateHarnessPolicy(coerceHarnessPolicy(raw)), problem: null };
    } catch (error) {
      // The write paths validate, so this is a row edited around them. Failing every run of the
      // project over it would be worse than running the roles on their own harness.
      return { policy: null, problem: error instanceof Error ? error.message : String(error) };
    }
  }

  /** The project's value variables (not actions) by key — what `use.variable` in a policy reads. */
  static async variablesFor(projectId: string): Promise<Record<string, unknown>> {
    const rows = await AgentWorkflowVariable.findAll({ where: { projectId }, attributes: ['key', 'type', 'value'] });
    return Object.fromEntries(rows.filter((row) => row.type !== 'action').map((row) => [row.key, row.value]));
  }

  /**
   * How much room each harness has for a job that must run on `workerId` (or on any active worker).
   * A harness is gated only when it is gated on *every* worker that could take the job; its windows
   * come from the first binding that has a subscription.
   */
  static async capacityView(workerId: string | null, now: Date = new Date()): Promise<HarnessCapacityView> {
    const workers = workerId
      ? await AgentWorker.findAll({ where: { id: workerId } })
      : await AgentWorker.findAll({ where: { status: 'active' } });
    const view: HarnessCapacityView = {};
    if (!workers.length) return view;
    // Imported here and not at the top: the capacity service reaches the notification chain, which
    // extends an Adminizer class at load time. `AgentPipelineService` imports this file, so a static
    // import would put that chain under every module that queues a run — and under every test that
    // mocks Adminizer without it — for the sake of a path only an enabled policy takes.
    const { AgentCapacityService } = await import('./AgentCapacityService');
    const gatedBy = new Map<string, number>();
    for (const worker of workers) {
      for (const key of await AgentCapacityService.gatedHarnessKeys(worker, now)) gatedBy.set(key, (gatedBy.get(key) ?? 0) + 1);
    }
    const bindings = await AgentWorkerHarness.findAll({ where: { workerId: { [Op.in]: workers.map((worker) => worker.id) } } });
    const subscriptions = new Map<string, AgentHarnessSubscription>();
    const subscriptionIds = [...new Set(bindings.map((binding) => binding.subscriptionId).filter((id): id is string => Boolean(id)))];
    if (subscriptionIds.length) {
      for (const subscription of await AgentHarnessSubscription.findAll({ where: { id: { [Op.in]: subscriptionIds } } })) {
        subscriptions.set(subscription.id, subscription);
      }
    }
    for (const binding of bindings) {
      const entry = view[binding.harnessKey] ?? { gated: false, windows: {} };
      const subscription = binding.subscriptionId ? subscriptions.get(binding.subscriptionId) : undefined;
      if (subscription && !Object.keys(entry.windows).length) {
        for (const window of subscription.windows ?? []) entry.windows[window.key] = effectiveUsed(window, now);
      }
      view[binding.harnessKey] = entry;
    }
    // Gated on every considered worker. A harness no binding mentions stays out of the view: unknown, not blocked.
    for (const [key, count] of gatedBy) {
      const entry = view[key] ?? { gated: false, windows: {} };
      entry.gated = count >= workers.length;
      view[key] = entry;
    }
    return view;
  }

  /**
   * One decision per stage, in stage order. Sequential on purpose: `differFromPrevious` needs the
   * harness the previous stage was given.
   */
  static async plan(input: HarnessPlanInput): Promise<HarnessPlan> {
    const now = input.now ?? new Date();
    const { policy } = await this.policyFor(input.projectId);
    const keys = [...new Set(input.stages.map((stage) => stage.agentRoleKey))];
    const roles = new Map((await AgentRole.findAll({ where: { projectId: input.projectId, key: { [Op.in]: keys } } })).map((role) => [role.key, role]));

    // A manual executor (a command an administrator configured on the worker) replaces the command
    // outright: harness selection has nothing left to decide, and its harness is derived from that command.
    const manualExecutor = Boolean(input.override?.executorKey);
    // Capacity is only read when somebody might use it: it costs queries on every queued run.
    const needsCapacity = !manualExecutor && Boolean(policy?.enabled);
    const capacity = needsCapacity ? await this.capacityView(input.workerId, now) : {};
    // Same economy for variables: one query, and only for a policy that actually points at one.
    const usesVariables = !manualExecutor && Boolean(policy?.enabled) && JSON.stringify(policy).includes('"variable"');
    const variables = usesVariables ? await this.variablesFor(input.projectId) : {};

    const stages: StageHarnessPlan[] = [];
    let previous: string | null = null;
    for (let index = 0; index < input.stages.length; index += 1) {
      const stage = input.stages[index];
      const role = roles.get(stage.agentRoleKey);
      const support: RoleHarnessSupport = roleHarnessSupport(role?.config);
      if (manualExecutor) {
        stages.push({
          stageIndex: index, agentRoleKey: stage.agentRoleKey, harness: null, source: 'role', supported: support.supported,
          reason: 'исполнитель задан запуском (executorKey) — выбор харнесса не применяется',
          acpCommand: null, variant: null, legacyKey: support.legacyKey,
        });
        continue;
      }
      const decision = chooseStageHarness({
        stage,
        support,
        taskTags: input.taskTags,
        runHarness: input.override?.harness ?? null,
        policy,
        capacity,
        previousHarness: previous,
        variables,
      });
      const variant = decision.harness ? support.variants[decision.harness] ?? null : null;
      // `acpCommand` is replaced only when the chosen harness has its own declared command. The
      // role's own harness keeps launching from `config.acpCommand`, untouched, unless it also has
      // a variant entry (then the variant's model/reasoning apply to it too).
      stages.push({
        ...decision,
        stageIndex: index,
        agentRoleKey: stage.agentRoleKey,
        acpCommand: variant && decision.harness !== support.legacyKey ? variant.acpCommand : null,
        variant,
        legacyKey: support.legacyKey,
      });
      previous = decision.harness ?? previous;
    }
    return { policy, capacity, variables, stages };
  }

  /**
   * The model a stage runs with, once the harness is known. Most specific first, as before the
   * feature (launch → stage → role), with one change: a model written for another harness is never
   * carried over. A stage's `model` and the role's `model` are ids of the role's own harness; under
   * any other, only the variant's own model (or the harness default) is meaningful.
   */
  static modelFor(plan: StageHarnessPlan, stage: PipelineStageDef, role: { model?: string | null } | null, override: AgentRunExecutorOverride | null): string | null {
    const underOwnHarness = plan.harness === null || plan.harness === plan.legacyKey;
    return override?.model
      ?? (underOwnHarness ? stage.model ?? null : null)
      ?? plan.variant?.model
      ?? (underOwnHarness ? role?.model ?? null : null);
  }

  static reasoningFor(plan: StageHarnessPlan, override: AgentRunExecutorOverride | null): AgentReasoningLevel | null {
    return override?.reasoningLevel ?? plan.variant?.reasoningLevel ?? null;
  }
}
