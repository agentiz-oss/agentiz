import { MAX_PATCH_BYTES } from '../lib/workerApiBody';
import { AgentProject } from '../models/AgentProject';
import { AgentRole } from '../models/AgentRole';
import { AgentRun } from '../models/AgentRun';
import { AgentRunLog } from '../models/AgentRunLog';
import { AgentRunJob } from '../models/AgentRunJob';
import { AgentRunInteractionService } from './AgentRunInteractionService';
import { AgentStageExecution } from '../models/AgentStageExecution';
import { AgentTask } from '../models/AgentTask';
import { AgentTaskComment } from '../models/AgentTaskComment';
import { AgentWorker } from '../models/AgentWorker';
import { AgentRunDiff } from '../models/AgentRunDiff';
import { AgentGitConnection } from '../models/AgentGitConnection';
import { AgentProjectRepository } from '../models/AgentProjectRepository';
import { AgentRepository } from '../models/AgentRepository';
import { AgentWorkspaceProposal } from '../models/AgentWorkspaceProposal';
import { RepositoryResolverService, readTaskRepositoryMarker } from './RepositoryResolverService';
import { ActivityService } from './ActivityService';
import { branchFromTags, createGitProviderForTask, mergeFileOps, normalizeFileChanges, resolveTaskRepository } from '../lib/git';
import type { FileChange, FileOp } from '../lib/git';
import { DEFAULT_HOOK_TIMEOUT_SEC, MAX_HOOK_TIMEOUT_SEC, buildHookEnv } from '../lib/hookEnv';
import { listTaskAttachments } from '../lib/taskAttachments';
import { harnessColumnValue, harnessKeysForStages } from '../lib/harness';
import { HarnessPolicyService } from './HarnessPolicyService';
import { VERDICT_PROMPT_INSTRUCTION, extractVerdict } from '../lib/runVerdict';
import type { AgentRunVerdict } from '../types/agentiz';
import { nextScheduleOpen } from '../lib/activeHours';
import { hasUpstreamThread } from '../lib/taskManager';
import { generateWorkspaceBranch } from '../lib/workspaceBranch';
import { assertWorkspaceOwnership } from '../lib/workspaceOwnership';
import { workspaceRootWarning } from '../lib/workspaceRoots';
import { taskWorkspacePath } from '../lib/taskWorkspaces';
import { SELF_SETTLING_PROPOSAL_STATUSES, WorkspaceBusyError, isWorkspaceBusy } from '../lib/workspaceBusy';
import { AgentTaskWorkspace } from '../models/AgentTaskWorkspace';
import { assertValidSpec, isWorkspaceSource, orderedStages, resolveSpecById, resolveSpecForTask } from './PipelineSpecResolver';
import { resolveAgentExecutor } from './agents';
import type { AgentStageResult } from './agents';
import type {
  AgentRunTrigger,
  AgentTaskStatus,
  PipelineFinalActionDef,
  PipelineHookDef,
  PipelineSpecDef,
  PipelineWorkerWorkspaceDef,
  AgentRunExecutorOverride,
} from '../types/agentiz';
import { Op } from 'sequelize';

export interface RunConversationTurn {
  id: string;
  authorKind: string;
  authorName: string | null;
  body: string;
  createdAt: Date;
  runId: string | null;
}

/**
 * The directory a `worker_workspace` run executes in, resolved from the pipeline's
 * `source.workspace` at queue time. The path is resolved here rather than stored in the spec so
 * that correcting a path on the worker record fixes every pipeline pointing at it.
 */
export interface RunWorkspaceRef {
  workerId: string;
  workerName: string;
  /** null when the spec named the directory with `path` instead of a declared `workspaceKey`. */
  key: string | null;
  path: string;
  label: string | null;
  /** Create `path` if it does not exist yet, instead of failing. Only ever true for a `path`-named workspace. */
  createIfMissing: boolean;
  /** Stash work already in the directory rather than refusing the run. See PipelineWorkerWorkspaceDef. */
  stashDirty: boolean;
  git: { pushEnabled: boolean; remote: string } | null;
  /**
   * Set when no proposal holds this directory in the database, which makes any marker still lying
   * in the checkout stale by definition — the reservation table is the authority on who owns a
   * directory, and the marker is only that decision written where the worker can see it. Without
   * this a force-released reservation (a worker that never came back to run its reset) would leave
   * the path blocked by its own leftovers, with no proposal left anywhere to point a person at.
   */
  staleMarkerAllowed?: boolean;
  /**
   * Only on a `source.workspace.perTask` run: the role directory this task's own directory (`path`)
   * is cloned from when it does not exist yet. Absent on every other run, so their snapshots keep
   * exactly the keys they had before the field existed.
   */
  cloneFrom?: string;
}

export interface RunConversation {
  /** The new user message that should be treated as the main instruction. */
  primaryPrompt: RunConversationTurn | null;
  /** Complete task discussion available when the run was queued, oldest first. */
  messages: RunConversationTurn[];
  /** Results of earlier runs, including stage outputs when they exist. */
  priorRuns: Array<Record<string, unknown>>;
}

/** The role's config as the worker needs it: `harnesses` is the server's menu, not a stage setting. */
function withoutHarnesses(config: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!config) return {};
  const { harnesses: _menu, ...rest } = config;
  return rest;
}

function renderTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => values[key] ?? '');
}

/**
 * The body of a pull request opened from a worker directory.
 *
 * `Closes #N` only when the task is an issue **of the repository the PR is opened in**: GitHub
 * and GitLab both read that line as "merging closes the issue", and a number taken from another
 * repository's tracker would close an unrelated issue here.
 */
export function workspacePullRequestBody(
  task: Pick<AgentTask, 'id' | 'raw'>,
  repositoryId: string,
  runId: string,
  summary: string,
): string {
  const marker = readTaskRepositoryMarker(task.raw);
  const issue = marker && marker.repositoryId === repositoryId
    ? Number(marker.issueNumber ?? marker.issueIid)
    : NaN;
  return [
    Number.isInteger(issue) && issue > 0 ? `Closes #${issue}` : null,
    summary.trim() || null,
    `Automated by agentiz run \`${runId}\` for task \`${task.id}\`.`,
  ].filter(Boolean).join('\n\n');
}

async function writeLog(
  runId: string,
  projectId: string | null,
  stageExecutionId: string | null,
  level: 'debug' | 'info' | 'warn' | 'error',
  message: string,
  meta?: Record<string, unknown>,
): Promise<void> {
  await AgentRunLog.create({ runId, projectId, stageExecutionId, level, message, meta: meta ?? null });
}

export class AgentPipelineService {
  /**
   * Creates a run for a task: resolves which spec applies, freezes it into the run, and
   * pre-creates one pending AgentStageExecution per stage. Nothing is executed yet.
   */
  static async createRun(
    taskId: string,
    trigger: AgentRunTrigger = 'manual',
    options: {
      triggerCommentId?: string | null;
      pipelineSnapshot?: PipelineSpecDef;
      proposalId?: string | null;
      workspaceRevision?: number | null;
      executorOverride?: AgentRunExecutorOverride | null;
      /**
       * Run *this* spec instead of resolving one by tag.
       *
       * The workflow's half of the answer to "какой пайплайн запустится": a graph that says
       * «сначала разработчик, потом тестировщик» names two specs, and tag resolution cannot tell
       * them apart — both would resolve to whatever the task's tags point at. Absent (every
       * pre-existing caller) keeps the resolution exactly as it was.
       */
      pipelineSpecId?: string | null;
      /**
       * What the caller knows and the task does not — see `AgentRun.input`. A release run is told
       * which branches it is assembling this way; absent (every pre-existing caller) leaves the
       * column null and the hook environment exactly as it was.
       */
      input?: Record<string, unknown> | null;
    } = {},
  ): Promise<AgentRun> {
    const task = await AgentTask.findByPk(taskId);
    if (!task) throw new Error(`AgentTask ${taskId} not found`);

    const spec = options.pipelineSpecId
      ? await resolveSpecById(task, options.pipelineSpecId)
      : await resolveSpecForTask(task);
    const snapshot = options.pipelineSnapshot ?? spec.spec as PipelineSpecDef;
    assertValidSpec(snapshot);

    const [previousRun, latestHumanComment] = await Promise.all([
      AgentRun.findOne({ where: { taskId: task.id }, order: [['createdAt', 'DESC']] }),
      // A manually started run after a conversation still continues that conversation.  This
      // covers projects where the event trigger is disabled or was enabled only later.
      trigger === 'manual' && options.triggerCommentId === undefined
        ? AgentTaskComment.findOne({ where: { taskId: task.id, authorKind: 'human' }, order: [['createdAt', 'DESC']] })
        : Promise.resolve(null),
    ]);
    const triggerCommentId = options.triggerCommentId ?? latestHumanComment?.id ?? null;
    const run = await AgentRun.create({
      taskId: task.id,
      projectId: task.projectId,
      proposalId: options.proposalId ?? null,
      workspaceRevision: options.workspaceRevision ?? null,
      status: 'pending',
      trigger,
      triggerCommentId,
      previousRunId: previousRun?.id ?? null,
      executorOverride: options.executorOverride ?? null,
      input: options.input ?? null,
      pipelineSnapshot: snapshot,
      // Kept on the run itself: task.pipelineSpecId below is overwritten by every later run, and
      // the notification policy's pipeline scope must see the spec *this* run came from.
      pipelineSpecId: spec.id,
      currentStageIndex: 0,
    });

    const stages = orderedStages(snapshot);
    for (const [index, stage] of stages.entries()) {
      const role = await AgentRole.findOne({ where: { projectId: task.projectId, key: stage.agentRoleKey } });
      await AgentStageExecution.create({
        runId: run.id,
        stageIndex: index,
        role: stage.role,
        agentRoleId: role?.id ?? null,
        status: 'pending',
        input: { stage: stage as unknown as Record<string, unknown> },
      });
    }

    await task.update({ status: 'queued', pipelineSpecId: spec.id });
    await writeLog(run.id, run.projectId, null, 'info', `Run created from spec "${spec.name}" with ${stages.length} stage(s)`, {
      specId: spec.id,
      trigger,
    });

    return run;
  }

  /**
   * Executes every stage of the run in order, then performs the spec's final action.
   * File changes proposed by the stages are accumulated (later stages win on the same path) and
   * pushed as one commit — this is the "в конце она делает коммит, который улетает обратно
   * в git репозиторий" step.
   */
  static async executeRun(runId: string): Promise<AgentRun> {
    const run = await AgentRun.findByPk(runId);
    if (!run) throw new Error(`AgentRun ${runId} not found`);
    if (run.status === 'running') throw new Error(`AgentRun ${runId} is already running`);

    const task = await AgentTask.findByPk(run.taskId);
    const project = await AgentProject.findByPk(run.projectId);
    if (!task || !project) throw new Error(`AgentRun ${runId}: task or project is missing`);
    const job = await AgentRunJob.findOne({ where: { runId: run.id } });
    // The queue payload is the causal boundary. Local and external workers must see the same
    // conversation even if somebody writes another message while this run is waiting to start.
    const conversation = (job?.snapshot?.conversation as RunConversation | undefined)
      ?? await AgentWorkerJobBuilder.conversationForRun(run);

    await run.update({ status: 'running', startedAt: new Date(), waitingUntil: null, waitingReason: null });
    await task.update({ status: 'running' });

    const stages = orderedStages(run.pipelineSnapshot);
    const previousOutputs: Record<string, AgentStageResult> = {};
    // An ordered list, not a per-path map: delete after upsert collapses, and a rename touches two
    // paths at once, so sequence carries information a map would throw away.
    let fileOps: FileOp[] = [];
    let failed = false;
    let failureMessage: string | null = null;
    // Same rule as `resolveRunVerdict` for the external-worker path (AgentWorkerApiService.ts):
    // only a stage whose spec asked for one (`stage.verdict`) may set this, and the last such
    // stage in pipeline order wins. This is the in-process counterpart for the local worker
    // (`AgentWorkerQueueService`) — without it a project running only the built-in/stub executor
    // would never see a verdict at all, silently diverging from the external-worker path.
    let verdict: AgentRunVerdict | null = null;
    let verdictReason: string | null = null;

    for (const [index, stage] of stages.entries()) {
      const execution = await AgentStageExecution.findOne({ where: { runId: run.id, stageIndex: index } });
      if (!execution) continue;

      if (failed) {
        await execution.update({ status: 'skipped', finishedAt: new Date() });
        await writeLog(run.id, run.projectId, execution.id, 'warn', `Stage ${stage.order} (${stage.role}) skipped after earlier failure`);
        continue;
      }

      await run.update({ currentStageIndex: index });
      await execution.update({ status: 'running', startedAt: new Date() });

      try {
        const role = await AgentRole.findOne({ where: { projectId: project.id, key: stage.agentRoleKey } });
        if (!role) {
          throw new Error(`Agent role "${stage.agentRoleKey}" not found in project ${project.slug}`);
        }

        const executor = resolveAgentExecutor(role);
        const result = await executor.execute({
          project,
          task,
          run,
          stage,
          role,
          previousOutputs,
          conversation,
          log: (level, message, meta) => writeLog(run.id, run.projectId, execution.id, level, message, meta),
        });

        previousOutputs[stage.role] = result;
        fileOps = mergeFileOps(fileOps, normalizeFileChanges(result.fileChanges));

        if (stage.verdict) {
          const extracted = extractVerdict(result.summary);
          if (extracted.verdict) {
            verdict = extracted.verdict;
            verdictReason = extracted.reason;
          }
        }

        await execution.update({
          status: 'succeeded',
          output: { ...result.output, summary: result.summary },
          finishedAt: new Date(),
        });
        await writeLog(run.id, run.projectId, execution.id, 'info', `Stage ${stage.order} (${stage.role}) succeeded: ${result.summary}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await execution.update({ status: 'failed', errorMessage: message, finishedAt: new Date() });
        await writeLog(run.id, run.projectId, execution.id, 'error', `Stage ${stage.order} (${stage.role}) failed: ${message}`);
        if ((stage.onFail ?? 'stop') === 'stop') {
          failed = true;
          failureMessage = `Stage ${stage.order} (${stage.role}) failed: ${message}`;
        }
      }
    }

    const summaryLines = Object.entries(previousOutputs).map(([role, result]) => `- ${role}: ${result.summary}`);
    const summary = summaryLines.join('\n');

    if (failed) {
      await run.update({
        status: 'failed',
        finishedAt: new Date(),
        resultSummary: summary || null,
        errorMessage: failureMessage,
        verdict,
        verdictReason,
      });
      await task.update({ status: 'failed' });
      await writeLog(run.id, run.projectId, null, 'error', `Run failed: ${failureMessage}`);
      return run;
    }

    if (this.verdictBlocksDelivery(run.pipelineSnapshot.finalAction, verdict)) {
      await this.withholdFinalAction(run, task, summary, verdict, verdictReason);
      await run.update({ status: 'succeeded', finishedAt: new Date(), resultSummary: summary || null, errorMessage: null, verdict, verdictReason });
      await task.update({ status: 'new' });
      return run;
    }

    try {
      await this.applyFinalAction({
        run,
        task,
        project,
        changes: fileOps,
        summary,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await run.update({ status: 'failed', finishedAt: new Date(), resultSummary: summary || null, errorMessage: message, verdict, verdictReason });
      await task.update({ status: 'failed' });
      await writeLog(run.id, run.projectId, null, 'error', `Final action failed: ${message}`);
      return run;
    }

    await run.update({ status: 'succeeded', finishedAt: new Date(), resultSummary: summary || null, errorMessage: null, verdict, verdictReason });
    const finalTaskStatus: AgentTaskStatus = this.taskStatusAfter(run.pipelineSnapshot.finalAction);
    await task.update({ status: finalTaskStatus });
    await writeLog(run.id, run.projectId, null, 'info', `Run succeeded, task moved to "${finalTaskStatus}"`);

    return run;
  }

  /** Creates the run and queues exactly one durable worker job. Execution happens out of request. */
  static async runTask(
    taskId: string,
    trigger: AgentRunTrigger = 'manual',
    options: {
      triggerCommentId?: string | null;
      executorOverride?: AgentRunExecutorOverride | null;
      pipelineSpecId?: string | null;
      /**
       * What the caller knows and the task does not — see `AgentRun.input`. A release run is told
       * which branches it is assembling this way; absent (every pre-existing caller) leaves the
       * column null and the hook environment exactly as it was.
       */
      input?: Record<string, unknown> | null;
    } = {},
  ): Promise<AgentRun> {
    const run = await this.createRun(taskId, trigger, options);
    try {
      await AgentWorkerJobBuilder.enqueueRun(run);
    } catch (error) {
      if (isWorkspaceBusy(error) && !run.proposalId) {
        // Early, not broken: stays pending and the job reaper queues it once the directory frees.
        await run.update({ waitingReason: 'workspace_reserved', waitingUntil: null });
        await writeLog(run.id, run.projectId, null, 'info', `Run waits for its workspace: ${error.message}`);
        return run;
      }
      // Building the payload resolves the repository or the worker directory, so it fails on a
      // misconfiguration. Without this the run would stay `pending` and the task `queued` forever,
      // with the real reason visible only to whoever made the request.
      const message = error instanceof Error ? error.message : String(error);
      await run.update({ status: 'failed', finishedAt: new Date(), errorMessage: message });
      await AgentTask.update({ status: 'failed' }, { where: { id: run.taskId } });
      if (run.proposalId && !(await AgentRunJob.findOne({ where: { runId: run.id, jobKind: 'pipeline' } }))) {
        await AgentWorkspaceProposal.update({
          status: 'rejected', reservationKey: null, rejectedAt: new Date(), lastError: message,
        }, { where: { id: run.proposalId } });
      }
      await writeLog(run.id, run.projectId, null, 'error', `Run could not be queued: ${message}`);
      throw error;
    }
    return run;
  }

  /**
   * Starts the matching pipeline for a newly written human message when that event is enabled.
   *
   * **У задачи один хозяин.** While a workflow owns the task (`AgentTask.currentWorkflowRunId`,
   * maintained by `lib/workflow/runStore.ts`), this stays out of the way: one comment would
   * otherwise produce two runs — this one, on whatever spec the task's tags resolve to, and the
   * graph's own, on the spec the graph named — and the two would fight over the same task. The
   * behaviour outside a flow is unchanged, which is what `spec.triggers.humanComment` still means.
   */
  static async runForHumanComment(taskId: string, commentId: string): Promise<AgentRun | null> {
    const task = await AgentTask.findByPk(taskId);
    if (!task) throw new Error(`AgentTask ${taskId} not found`);
    if (task.currentWorkflowRunId) {
      console.info(
        `[app-agentiz] task ${task.id} is driven by workflow run ${task.currentWorkflowRunId};`
        + ' humanComment run skipped in favour of the flow',
      );
      return null;
    }
    const { TaskDependencyService } = await import('./TaskDependencyService');
    if (await TaskDependencyService.isWaiting(task.id)) {
      console.info(`[app-agentiz] task ${task.id} waits for other tasks; humanComment run skipped`);
      return null;
    }
    const spec = await resolveSpecForTask(task);
    if (spec.spec.triggers?.humanComment !== true) return null;
    return this.runTask(taskId, 'human_comment', { triggerCommentId: commentId });
  }

  /**
   * Writes the run's outcome into the task's comment thread as an `agent` comment.
   *
   * Called for successful runs (from applyFinalAction) and for failed/cancelled ones (from
   * AgentWorkerApiService.applyResult) — a failure is precisely what a person needs to read in the
   * tracker, so it must not be the case that only successes leave a trace.
   *
   * Deliberately best-effort: a comment must never be the reason a finished run is recorded as
   * failed, so a write error only lands in the run log.
   */
  static async reportToTaskThread(run: AgentRun, task: AgentTask, summary: string): Promise<void> {
    try {
      await AgentTaskComment.create({
        taskId: task.id,
        authorKind: 'agent',
        authorName: `run ${run.id.slice(0, 8)}`,
        authorId: null,
        runId: run.id,
        body: summary || 'Запуск завершён без текстового результата.',
        externalId: null,
        externalUrl: null,
        meta: { kind: 'run.finished', runId: run.id, runStatus: run.status },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await writeLog(run.id, run.projectId, null, 'warn', `Could not add the agent comment to the task: ${message}`);
    }
  }

  /**
   * Where the task ends up once the run succeeded.
   *
   * `waiting_review` means a person still has to look: either a PR is open upstream, or the change
   * is held in Agentiz by `requireApproval` and nothing has been pushed at all.
   */
  static taskStatusAfter(action: PipelineFinalActionDef): AgentTaskStatus {
    if (action.requireApproval && (action.type === 'commit' || action.type === 'commit_and_pr')) return 'waiting_review';
    return action.type === 'commit_and_pr' ? 'waiting_review' : 'done';
  }

  /**
   * `finalAction.requirePass`: anything but an explicit `pass` keeps the work out of the repository.
   * A missing marker counts as "not passed" on purpose — the reviewer was asked and did not say yes.
   * Absent flag ⇒ always false, which is what keeps every spec written before it byte-identical.
   */
  static verdictBlocksDelivery(action: PipelineFinalActionDef | undefined, verdict: string | null | undefined): boolean {
    return action?.requirePass === true && verdict !== 'pass';
  }

  static verdictBlockedMessage(verdict: string | null | undefined, reason: string | null | undefined): string {
    const why = verdict === 'fail' ? `verdict fail${reason ? `: ${reason}` : ''}` : 'no verdict marker';
    return `Final action skipped (finalAction.requirePass, ${why}); diff kept on the run, task moved to "new"`;
  }

  /**
   * The `requirePass` exit shared by the local and the worker path. The thread comment is what
   * applyFinalAction would have written first anyway — a run whose work was turned down must leave
   * the same trace in the task as one whose work was taken. It carries `runId`, so it never wakes a
   * comment trigger: the next round is started by the workflow's own remark, not by this. Called
   * *before* the run turns terminal, like applyFinalAction: that write wakes the workflow, whose
   * remark must land in the thread after the summary it answers.
   */
  static async withholdFinalAction(
    run: AgentRun,
    task: AgentTask,
    summary: string,
    verdict: string | null,
    verdictReason: string | null,
  ): Promise<void> {
    await this.reportToTaskThread(run, task, summary);
    await writeLog(run.id, run.projectId, null, 'warn', this.verdictBlockedMessage(verdict, verdictReason));
  }

  static async applyFinalAction(params: {
    run: AgentRun;
    task: AgentTask;
    project: AgentProject;
    changes: Array<FileChange | FileOp>;
    summary: string;
    /** Stored diff, when the caller already wrote one; used to hold the change back. */
    diff?: AgentRunDiff | null;
  }): Promise<void> {
    const { run, task, project, summary, diff } = params;
    const changes = normalizeFileChanges(params.changes);
    const action = run.pipelineSnapshot.finalAction;
    const templateValues = {
      taskId: task.id,
      externalId: task.externalId,
      title: task.title,
      summary,
    };

    // The run always reports into the local task thread, whatever it does upstream: the built-in
    // tracker is where a person reads what the machine did, and it must work even for a project
    // with no reachable external system at all.
    await this.reportToTaskThread(run, task, summary);

    if (action.type === 'none') {
      await writeLog(run.id, run.projectId, null, 'info', 'Final action: none, nothing pushed back');
      return;
    }

    if (action.type === 'comment_only') {
      // A task created in Agentiz has no upstream thread, and a pipeline that works in a worker
      // directory is routinely exactly that: a local task, a prepared directory, no git provider
      // anywhere. reportToTaskThread above already delivered the summary to the only place it can
      // go, so the action is done — failing here would fail a run whose every stage succeeded.
      if (!hasUpstreamThread(task.sourceType)) {
        await writeLog(run.id, run.projectId, null, 'info',
          'Final action: comment_only, reported in the local task thread — this task has no external tracker');
        return;
      }
      // Deliberately the *task's* provider, not the run's code repository: a comment belongs where
      // the task lives, and those are not always the same place.
      const provider = await createGitProviderForTask(task, project);
      const body = `Agentiz run \`${run.id}\` finished.\n\n${summary}`;
      const comment = await provider.commentOnTask(task.externalId, body);
      await run.update({ responseUrl: comment.url });
      await writeLog(run.id, run.projectId, null, 'info', `Final action: commented on task, ${comment.url}`);
      return;
    }

    if (changes.length === 0) {
      throw new Error(`Final action ${action.type} requested but no stage produced file changes`);
    }

    // Nothing reaches the repository: the diff is already stored, and somebody applies it later
    // through applyStoredDiff. Not an error — this is what the pipeline was configured to do.
    if (action.requireApproval) {
      await writeLog(run.id, run.projectId, null, 'info',
        `Final action: ${action.type} held for approval, ${changes.length} operation(s) waiting in Agentiz`,
        { diffId: diff?.id ?? null });
      await ActivityService.record({
        type: 'run.held_for_approval',
        projectId: run.projectId,
        runId: run.id,
        taskId: task.id,
        title: 'Изменения удержаны до одобрения',
        body: summary || `${changes.length} operation(s) ждут одобрения в Agentiz`,
        data: { diffId: diff?.id ?? null, operations: changes.length },
      });
      return;
    }

    await this.pushChanges({ run, task, project, action, changes, summary, templateValues, diff: diff ?? null });
  }

  /**
   * Commits the operations and, for `commit_and_pr`, opens the pull request.
   *
   * Shared by the automatic path and by `applyStoredDiff`, so an approved change goes through
   * exactly the same code as an unattended one.
   */
  private static async pushChanges(params: {
    run: AgentRun;
    task: AgentTask;
    project: AgentProject;
    action: PipelineFinalActionDef;
    changes: FileOp[];
    summary: string;
    templateValues: Record<string, string>;
    diff: AgentRunDiff | null;
  }): Promise<void> {
    const { run, task, project, action, changes, summary, templateValues, diff } = params;
    // The repository the code was taken from — the commit goes back into it, not into whichever
    // repository the task happened to arrive from.
    const provider = await this.providerForRunCode(run, task, project);
    const baseBranch = run.baseRef ?? project.repoConfig?.defaultBranch;

    // `commit` pushes onto the target branch itself; `commit_and_pr` keeps the work on its own
    // branch so the pull request has something to compare against.
    const branch = action.type === 'commit'
      ? (action.branch?.trim() || baseBranch || 'main')
      : `${action.branchPrefix ?? 'agentiz/'}${task.externalId}`;

    const message = renderTemplate(
      action.commitMessageTemplate ?? 'agentiz: {{title}} (#{{externalId}})',
      templateValues,
    );

    const commit = await provider.commitChanges({ branch, baseBranch, message, changes });
    // The branch is recorded on the run, not just in the log line below: it is computed here from
    // the spec and the task, so without this the only place it survived was prose, and a workflow
    // asking «на какой ветке работа» would have to re-derive it from the snapshot.
    await run.update({ branch, commitSha: commit.sha, commitUrl: commit.url });
    if (diff) await diff.update({ appliedAt: new Date(), appliedCommitSha: commit.sha });
    await writeLog(run.id, run.projectId, null, 'info', `Committed ${changes.length} operation(s) to ${branch}: ${commit.url}`);

    if (action.type === 'commit') return;

    const pr = await provider.openPullRequest({
      branch,
      baseBranch,
      title: renderTemplate(action.pullRequestTitleTemplate ?? 'agentiz: {{title}}', templateValues),
      body: `Automated by agentiz run \`${run.id}\` for task #${task.externalId}.\n\n${summary}`,
    });
    await run.update({ responseUrl: pr.url });
    await writeLog(run.id, run.projectId, null, 'info', `Opened pull request ${pr.url}`);
    await ActivityService.record({
      type: 'pr.opened',
      projectId: run.projectId,
      runId: run.id,
      taskId: task.id,
      title: 'Открыт pull request',
      body: pr.url,
      data: { prUrl: pr.url, branch, commitSha: run.commitSha },
    });
  }

  /**
   * Pushes a diff that `requireApproval` held back.
   *
   * Refuses a second application rather than producing a second commit: the panel button is easy to
   * press twice, and `appliedAt` is the only thing standing between that and a duplicate.
   */
  static async applyStoredDiff(runId: string, actor = 'admin'): Promise<AgentRunDiff> {
    const diff = await AgentRunDiff.findOne({ where: { runId } });
    if (!diff) throw new Error(`Run ${runId} has no stored diff`);
    if (diff.appliedAt) {
      throw new Error(`Run ${runId} was already applied at ${diff.appliedAt.toISOString()} (commit ${diff.appliedCommitSha ?? 'unknown'})`);
    }

    const run = await AgentRun.findByPk(runId);
    if (!run) throw new Error(`AgentRun ${runId} not found`);
    if (isWorkspaceSource(run.pipelineSnapshot.source)) {
      throw new Error('Workspace diffs are applied only by their pinned worker through proposal approval');
    }
    const [task, project] = await Promise.all([AgentTask.findByPk(run.taskId), AgentProject.findByPk(run.projectId)]);
    if (!task || !project) throw new Error(`AgentRun ${runId}: task or project is missing`);

    const action = run.pipelineSnapshot.finalAction;
    const changes = normalizeFileChanges(diff.ops ?? []);
    if (changes.length === 0) throw new Error(`Run ${runId} stored no file operations to apply`);

    await this.pushChanges({
      run,
      task,
      project,
      action,
      changes,
      summary: run.resultSummary ?? '',
      templateValues: { taskId: task.id, externalId: task.externalId, title: task.title, summary: run.resultSummary ?? '' },
      diff,
    });

    await task.update({ status: action.type === 'commit_and_pr' ? 'waiting_review' : 'done' });
    await writeLog(run.id, run.projectId, null, 'info', `Stored diff applied by ${actor}`, { diffId: diff.id });
    return diff;
  }

  /**
   * The repository this pipeline pinned, if it pinned one.
   *
   * Only a repository already linked to the same project is accepted: a pipeline naming an
   * arbitrary `AgentRepository.id` must not become a way to reach a repository the project was
   * never given.
   */
  static async pinnedRepository(
    spec: PipelineSpecDef,
    project: AgentProject,
  ): Promise<{ repository: AgentRepository; connection: AgentGitConnection; link: AgentProjectRepository } | null> {
    const repositoryId = spec.source?.repositoryId?.trim();
    if (!repositoryId) return null;

    const link = await AgentProjectRepository.findOne({
      where: { projectId: project.id, repositoryId, isActive: true },
    });
    if (!link) {
      throw new Error(
        `Pipeline points at repository ${repositoryId}, which is not linked to project ${project.slug} (or the link is disabled)`,
      );
    }
    const [repository, connection] = await Promise.all([
      AgentRepository.findByPk(link.repositoryId),
      AgentGitConnection.findByPk(link.connectionId),
    ]);
    if (!repository || !connection) {
      throw new Error(`Pipeline repository ${repositoryId} has lost its repository or connection row`);
    }
    return { repository, connection, link };
  }

  /**
   * The provider the run's **code** goes through — for checkout and for the commit alike.
   *
   * One repository per run, used at both ends: the code is committed back where it was taken from.
   * Note that this is not always the same provider as the task's — a task can arrive from one
   * place while the code being changed lives in another, which is exactly what pinning is for.
   * Comments go to the task's provider, not to this one.
   */
  /**
   * `finalAction.openPullRequest` for a worker directory: called once the worker reported the
   * branch pushed, never earlier — a PR against a branch that is not in the remote yet is refused
   * by the platform, and for a workspace run delivery is a separate job that starts after the run
   * is already terminal.
   *
   * Never throws. The push itself succeeded and is already recorded; a PR the platform refused
   * (no permission, a PR for that branch already open) is a line in the run log, not a failed
   * delivery. Returns the PR url when one was opened.
   */
  static async openWorkspacePullRequest(proposal: AgentWorkspaceProposal): Promise<string | null> {
    const run = proposal.latestRunId ? await AgentRun.findByPk(proposal.latestRunId) : null;
    const action = run?.pipelineSnapshot?.finalAction;
    if (!run || action?.openPullRequest !== true) return null;

    const branch = proposal.targetBranch?.trim();
    if (!branch || branch === proposal.baseBranch) {
      await writeLog(run.id, run.projectId, null, 'warn',
        'Pull request не открыт: изменения ушли не в отдельную ветку (targetBranch.mode должен быть "new")');
      return null;
    }
    try {
      const [task, project] = await Promise.all([
        AgentTask.findByPk(proposal.taskId),
        AgentProject.findByPk(proposal.projectId),
      ]);
      if (!task || !project) throw new Error('задача или проект запуска не найдены');
      const pinned = await this.pinnedRepository(run.pipelineSnapshot, project);
      if (!pinned) throw new Error('у пайплайна не указан source.repositoryId');

      const summary = run.resultSummary ?? '';
      const values = { taskId: task.id, externalId: task.externalId, title: task.title, summary };
      const provider = await RepositoryResolverService.providerFor(
        pinned.repository, pinned.connection, proposal.baseBranch ?? pinned.link.config?.defaultBranch,
      );
      const pr = await provider.openPullRequest({
        branch,
        baseBranch: proposal.baseBranch ?? undefined,
        title: renderTemplate(action.pullRequestTitleTemplate ?? '{{title}}', values).slice(0, 250),
        body: workspacePullRequestBody(task, pinned.repository.id, run.id, summary),
      });
      await run.update({ responseUrl: pr.url });
      // A task's own directory is removed once this request is merged; the sweep needs its number.
      await AgentTaskWorkspace.update(
        { repositoryId: pinned.repository.id, pullRequestNumber: String(pr.number), pullRequestUrl: pr.url, branch },
        { where: { workerId: proposal.workerId, path: proposal.workspacePath } },
      );
      await writeLog(run.id, run.projectId, null, 'info', `Opened pull request ${pr.url}`);
      await ActivityService.record({
        type: 'pr.opened',
        projectId: run.projectId,
        runId: run.id,
        taskId: task.id,
        title: 'Открыт pull request',
        body: pr.url,
        data: { prUrl: pr.url, branch, commitSha: proposal.pushedCommitSha ?? run.commitSha },
      });
      return pr.url;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await writeLog(run.id, run.projectId, null, 'warn', `Pull request не открыт: ${message}`, { branch });
      return null;
    }
  }

  static async providerForRunCode(run: AgentRun, task: AgentTask, project: AgentProject) {
    const pinned = await this.pinnedRepository(run.pipelineSnapshot, project);
    if (!pinned) return createGitProviderForTask(task, project);
    return RepositoryResolverService.providerFor(
      pinned.repository,
      pinned.connection,
      run.baseRef ?? pinned.link.config?.defaultBranch,
    );
  }

  static async cancelRun(runId: string, reason = 'Cancelled by user'): Promise<AgentRun> {
    const run = await AgentRun.findByPk(runId);
    if (!run) throw new Error(`AgentRun ${runId} not found`);
    if (run.status === 'succeeded' || run.status === 'failed') {
      throw new Error(`AgentRun ${runId} already finished with status ${run.status}`);
    }
    const job = await AgentRunJob.findOne({ where: { runId } });
    if (job) await AgentRunInteractionService.closeForJob(job, 'cancelled', reason);
    if (job && (job.status === 'queued' || job.status === 'released')) {
      await job.update({ status: 'cancelled', cancelRequestedAt: new Date(), cancelReason: reason });
      await run.update({ status: 'cancelled', finishedAt: new Date(), errorMessage: reason });
      await AgentRunInteractionService.setTaskStatusConsideringActiveRuns(run.taskId, 'cancelled');
      await writeLog(run.id, run.projectId, null, 'warn', `Queued run cancelled: ${reason}`);
      await this.releaseProposalAfterCancel(run, reason);
      return run;
    }
    if (job && (job.status === 'leased' || job.status === 'running')) {
      await job.update({ cancelRequestedAt: new Date(), cancelReason: reason });
      await writeLog(run.id, run.projectId, null, 'warn', `Cancel requested for worker job: ${reason}`);
      // The proposal is deliberately left alone: this run is still executing, and its own result
      // decides the workspace — the worker is the only thing that can clear its on-disk marker.
      return run;
    }
    await run.update({ status: 'cancelled', finishedAt: new Date(), errorMessage: reason });
    await AgentRunInteractionService.setTaskStatusConsideringActiveRuns(run.taskId, 'cancelled');
    await writeLog(run.id, run.projectId, null, 'warn', `Run cancelled: ${reason}`);
    await this.releaseProposalAfterCancel(run, reason);
    return run;
  }

  /**
   * Cancelling a run also settles the workspace it had reserved.
   *
   * Until this existed, "отменить" left the proposal in `working` holding the directory against
   * every later run, with `reject` answering 409 because there was nothing to review — the single
   * most common way a workspace got stuck. Answering it as a reject is safe now that a reset
   * stashes rather than deletes: the files survive as `stash apply <sha>` on the worker, and
   * nothing the person cancelling might have wanted is spent.
   *
   * Never fatal to the cancel itself. If queuing the reset fails the run is still cancelled, and
   * AgentJobReaperService picks the stranded proposal up on its next sweep.
   */
  private static async releaseProposalAfterCancel(run: AgentRun, reason: string): Promise<void> {
    if (!run.proposalId) return;
    const proposal = await AgentWorkspaceProposal.findByPk(run.proposalId);
    if (!proposal?.reservationKey) return;
    try {
      const { AgentWorkspaceProposalService } = await import('./AgentWorkspaceProposalService');
      await AgentWorkspaceProposalService.release(proposal.id, 'system:cancel', { reason });
      await writeLog(run.id, run.projectId, null, 'info',
        `Workspace ${proposal.workspacePath} освобождается: изменения уйдут в git stash`,
        { proposalId: proposal.id });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await writeLog(run.id, run.projectId, null, 'warn',
        `Не удалось освободить workspace после отмены: ${message}`, { proposalId: proposal.id });
    }
  }

  static async log(
    runId: string,
    projectId: string | null,
    stageExecutionId: string | null,
    level: 'debug' | 'info' | 'warn' | 'error',
    message: string,
    meta?: Record<string, unknown>,
  ): Promise<void> {
    await writeLog(runId, projectId, stageExecutionId, level, message, meta);
  }
}

export class AgentWorkerJobBuilder {
  static async enqueueRun(run: AgentRun): Promise<AgentRunJob> {
    const snapshot = await this.buildSnapshot(run);
    // Only the machine holding the directory can run such a job, so the restriction is recorded on
    // the job itself and enforced by every claim query rather than checked after the fact.
    const workspace = snapshot.workspace as RunWorkspaceRef | null;
    const requiredWorkerId = run.executorOverride?.workerId ?? workspace?.workerId ?? null;
    // Only an executor choice pins a worker: a model or a thinking level travels with the job and
    // any worker may run it.
    if (workspace && run.executorOverride?.workerId && workspace.workerId !== run.executorOverride.workerId) {
      throw new Error('Selected executor belongs to a different worker than the pipeline workspace');
    }
    // Mirrored out of the snapshot for the same reason: the claim query has to filter on it in SQL.
    const repositoryId = (snapshot.repository as { repositoryId?: string } | null)?.repositoryId ?? null;
    const proposalId = (snapshot.proposal as { id?: string } | null)?.id ?? null;
    // The claim gate filters on the single-key column; the full list stays in the snapshot for
    // the exact `mixed` check and for the UI.
    const harnessKey = harnessColumnValue((snapshot.harnessKeys as string[] | undefined) ?? []);
    const constraints = run.pipelineSnapshot.constraints;
    const priority = Math.min(Math.max(Math.floor(constraints?.priority ?? 100), 1), 1000);
    // The job's own working-hours window is an internal property, so it does belong in
    // availableAt — unlike any worker-side gate, which lives in the claim.
    const scheduleWindow = constraints?.activeHours ?? null;
    const availableAt = scheduleWindow ? nextScheduleOpen(scheduleWindow, new Date()) : new Date();
    const [job, created] = await AgentRunJob.findOrCreate({
      where: { runId: run.id, jobKind: 'pipeline' },
      defaults: {
        runId: run.id,
        projectId: run.projectId,
        jobKind: 'pipeline',
        proposalId,
        status: 'queued',
        priority,
        attempt: 0,
        workerId: null,
        repositoryId,
        requiredWorkerId,
        harnessKey,
        scheduleWindow,
        leaseTokenHash: null,
        lockedUntil: null,
        availableAt,
        cancelRequestedAt: null,
        cancelReason: null,
        snapshot,
        result: null,
        lastError: null,
      },
    });
    if (!created && job.status === 'released') {
      await job.update({ status: 'queued', availableAt, snapshot, repositoryId, requiredWorkerId, proposalId, harnessKey, scheduleWindow });
      // The snapshot was rebuilt, so the policy looked at the run again — say what it decided now.
      await this.logHarnessDecisions(run, snapshot);
    }
    if (created) {
      await this.logHarnessDecisions(run, snapshot);
      await writeLog(run.id, run.projectId, null, 'info', 'Worker job queued', {
        jobId: job.id,
        ...(workspace ? { workerId: workspace.workerId, workspace: workspace.key, path: workspace.path } : {}),
      });
      if (workspace?.cloneFrom) {
        // The task's directory is remembered so it can be removed once its pull request is merged.
        const [row, fresh] = await AgentTaskWorkspace.findOrCreate({
          where: { workerId: workspace.workerId, path: workspace.path },
          defaults: {
            projectId: run.projectId, taskId: run.taskId, workerId: workspace.workerId,
            path: workspace.path, basePath: workspace.cloneFrom, lastRunId: run.id,
          },
        });
        // A task directory removed after a merge comes back if the task is run again.
        if (!fresh) {
          if (row.status === 'removal_queued') {
            // Rework after the merge: the removal nobody has picked up yet must not delete the
            // directory under this run. One already running finishes, and this run clones it anew.
            await AgentRunJob.update(
              { status: 'cancelled', cancelRequestedAt: new Date(), cancelReason: 'task ran again' },
              { where: { jobKind: 'workspace_remove', workspaceKey: job.workspaceKey, status: 'queued' } },
            );
          }
          await row.update({ lastRunId: run.id, status: 'active', removedAt: null, lastError: null });
        }
        await writeLog(run.id, run.projectId, null, 'info',
          `Папка задачи: ${workspace.path} (клон ${workspace.cloneFrom}, удаляется после слияния PR)`,
          { taskWorkspaceId: row.id });
      }
      if (workspace) {
        // Allowed for now (decision of 2026-12-08), but said out loud on every run: a directory
        // outside the worker's roots is how workspaces ended up scattered across the machine.
        const worker = await AgentWorker.findByPk(workspace.workerId);
        const warning = worker ? workspaceRootWarning(worker, workspace.path) : null;
        if (warning) {
          await writeLog(run.id, run.projectId, null, 'warn', warning,
            { workerId: workspace.workerId, path: workspace.path, workspaceRoots: worker?.workspaceRoots ?? [] });
        }
      }
    }
    return job;
  }

  /**
   * One run-log line per stage whose harness was *decided* rather than inherited: pinned by a
   * launch, a tag or a stage, chosen by the policy, or taken from a role that could have run
   * elsewhere. A role with a single harness and no policy says nothing — that is every run before
   * this feature, and a line per stage would only bury the useful ones.
   */
  private static async logHarnessDecisions(run: AgentRun, snapshot: Record<string, unknown>): Promise<void> {
    for (const stage of (snapshot.stages as Array<Record<string, any>> | undefined) ?? []) {
      const harness = stage.harness as { key: string | null; source: string; reason: string; supported: string[] } | undefined;
      if (!harness || (harness.source === 'role' && (harness.supported?.length ?? 0) < 2)) continue;
      await writeLog(run.id, run.projectId, null, 'info',
        `Харнесс этапа ${stage.order} «${stage.agentRoleKey}»: ${harness.key ?? '—'} — ${harness.reason}`,
        { stage: stage.order, harness: harness.key, source: harness.source, supported: harness.supported });
    }
  }

  static async buildSnapshot(run: AgentRun): Promise<Record<string, unknown>> {
    const [task, project] = await Promise.all([
      AgentTask.findByPk(run.taskId),
      AgentProject.findByPk(run.projectId),
    ]);
    if (!task || !project) throw new Error(`AgentRun ${run.id}: task or project is missing`);

    const conversation = await this.conversationForRun(run);
    const override = run.executorOverride?.executorKey
      ? await this.resolveExecutorOverride(run.executorOverride, project.id)
      : null;
    // Which harness each stage launches, decided once for the whole run (lib/harnessPolicy.ts): the
    // launch, the task's `engine:` tag, the stage, then the project's policy, then the role itself.
    // Sequential inside, because a reviewer may be asked to differ from the stage before it.
    const orderedSpecStages = orderedStages(run.pipelineSnapshot);
    const specSource = run.pipelineSnapshot.source;
    const harnessPlan = await HarnessPolicyService.plan({
      projectId: project.id,
      taskTags: task.tags ?? [],
      stages: orderedSpecStages,
      workerId: run.executorOverride?.workerId ?? (isWorkspaceSource(specSource) ? specSource!.workspace.workerId : null),
      override: run.executorOverride ?? null,
    });
    const stages = await Promise.all(orderedSpecStages.map(async (stage, index) => {
      const role = await AgentRole.findOne({ where: { projectId: project.id, key: stage.agentRoleKey } });
      const stageHarness = harnessPlan.stages[index];
      const execution = await AgentStageExecution.findOne({ where: { runId: run.id, stageIndex: index } });
      // Only a verdict stage's prompt carries the marker instruction — a role that never asks for
      // one must not be told a format it doesn't need.
      const systemPrompt = stage.verdict
        ? [role?.systemPrompt, VERDICT_PROMPT_INSTRUCTION].filter(Boolean).join('\n\n')
        : role?.systemPrompt ?? null;
      return {
        executionId: execution?.id ?? null,
        stageIndex: index,
        order: stage.order,
        role: stage.role,
        agentRoleKey: stage.agentRoleKey,
        onFail: stage.onFail,
        // A flow property, not agent config — same reasoning as onFail sitting beside it rather
        // than under `agent`. Absent/false is the pre-existing shape (no such key in old snapshots).
        verdict: !!stage.verdict,
        runtime: stage.runtime ?? null,
        systemPrompt,
        agent: {
          kind: override ? 'openhands-acp' : String((role?.config as any)?.executor ?? 'stub'),
          // Most specific first: what a person picked for this launch, then the spec's own
          // per-stage override, then the role — so one role can run under different models across
          // stages/pipelines without cloning it, and a manual launch can still overrule both.
          model: HarnessPolicyService.modelFor(stageHarness, stage, role, run.executorOverride ?? null),
          // Nothing but a manual launch sets this today; absent leaves the CLI's own default, which
          // is what every run did before the field existed.
          reasoningLevel: HarnessPolicyService.reasoningFor(stageHarness, run.executorOverride ?? null),
          allowedTools: role?.allowedTools ?? [],
          config: override
            ? { ...withoutHarnesses(role?.config), acpCommand: override.acpCommand }
            : { ...withoutHarnesses(role?.config), ...(stageHarness.acpCommand ? { acpCommand: stageHarness.acpCommand } : {}) },
        },
        // Why this harness, for the run log and the panel. The worker ignores it: what it launches
        // is `agent.config.acpCommand`, and nothing else about the choice reaches it.
        harness: { key: stageHarness.harness, source: stageHarness.source, reason: stageHarness.reason, supported: stageHarness.supported },
      };
    }));

    const source = run.pipelineSnapshot.source;
    const workspace = isWorkspaceSource(source)
      ? await this.resolveWorkspace(source!.workspace as PipelineWorkerWorkspaceDef, task.projectId)
      : null;
    if (workspace && (source!.workspace as PipelineWorkerWorkspaceDef).perTask) {
      // The task's own directory, cloned from the role's on first use. Everything below —
      // reservation, push grant, busy key — then applies to the task directory, so tasks of one
      // role no longer wait for each other. The grant stays the role directory's: the clone has its
      // remotes and its credentials.
      const owner = await AgentWorker.findByPk(workspace.workerId);
      workspace.cloneFrom = workspace.path;
      workspace.path = taskWorkspacePath(owner!, workspace.key, workspace.path, task.id);
      workspace.key = null;
    }
    if (workspace) {
      // A reservation belongs to the *directory*, not to the name a spec happened to use for it:
      // `reservationKey` spells out the declared key while `workspacePath` is the same absolute path
      // either form resolves to. Matching only the key would let a spec rewritten from `path` to
      // `workspaceKey` (or back) open a second proposal on a directory that is already reserved —
      // the server would queue the job and only the worker's on-disk marker would refuse it.
      const reservation = await AgentWorkspaceProposal.findOne({
        where: {
          workerId: workspace.workerId,
          reservationKey: { [Op.ne]: null },
          [Op.or]: [
            { workspacePath: workspace.path },
            ...(workspace.key ? [{ reservationKey: `${workspace.workerId}:${workspace.key}` }] : []),
          ],
        },
      });
      if (reservation && reservation.id !== run.proposalId) {
        // Name the path as well when the spec used a key: the two differ precisely in the case this
        // check exists for, and the id alone sent the last investigation to the wrong proposal.
        const named = workspace.key ? `"${workspace.key}" (${workspace.path})` : `"${workspace.path}"`;
        // A bare id is where every one of these investigations stalled: it says nothing about which
        // task is holding the directory, whether anyone can still decide it, or where the button is.
        const holder = await AgentTask.findByPk(reservation.taskId);
        const message = `Workspace ${named} is reserved by proposal ${reservation.id}`
          + ` (${reservation.status}, task "${holder?.title ?? reservation.taskId}")`
          + ` — decide or release it on the run screen: /dashboard/agentiz-runs?runId=${reservation.latestRunId}`;
        if (SELF_SETTLING_PROPOSAL_STATUSES.includes(reservation.status)) throw new WorkspaceBusyError(message);
        throw new Error(message);
      }
      // No reservation ⇒ nothing owns the directory, so a marker left in it belongs to a proposal
      // that is already over and the worker may drop it. See RunWorkspaceRef.staleMarkerAllowed.
      workspace.staleMarkerAllowed = !reservation;
    }

    // finalAction 'none' never touches git (see finalize()), so a task-manager-only project with
    // no repository at all — neither its own repoConfig nor an integration — must still be able to
    // queue a job instead of failing before the first stage even runs.
    const finalAction = run.pipelineSnapshot.finalAction;
    let repository: Record<string, unknown> | null = null;
    // A worker directory pushes through its own `origin`, so a hosted repository is optional there:
    // pinning one only adds the cross-check that the checkout still points where the pipeline meant.
    // Without a pin, nothing is resolved — a directory on a worker is not required to correspond to
    // an AgentRepository at all, and falling back to the task's repository would invent one.
    const workspaceCommitPin = workspace && finalAction.type === 'commit'
      && !!(run.pipelineSnapshot.source?.repositoryId ?? '').trim();
    if ((!workspace && finalAction.type !== 'none') || workspaceCommitPin) {
      // The pipeline's own repository wins when it names one; otherwise the task decides, as before.
      const pinned = await AgentPipelineService.pinnedRepository(run.pipelineSnapshot, project);
      const resolved = pinned
        ? {
            provider: pinned.repository.provider,
            baseUrl: pinned.connection.baseUrl ?? undefined,
            owner: pinned.repository.owner,
            repo: pinned.repository.repo,
            defaultBranch: pinned.link.config?.defaultBranch ?? pinned.repository.defaultBranch ?? undefined,
            repositoryId: pinned.repository.id,
            cloneUrl: pinned.repository.cloneUrl ?? undefined,
          }
        : await resolveTaskRepository(task, project);
      const baseHost = resolved.baseUrl
        ? resolved.baseUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
        : resolved.provider === 'gitlab' ? 'gitlab.com' : 'github.com';
      const baseRef = workspace ? null : this.resolveBaseRef(task, run.pipelineSnapshot, resolved.defaultBranch);
      const baseSha = workspace ? null : await this.resolveBaseSha(run, task, project, baseRef!, resolved);
      if (!workspace) await run.update({ baseRef, baseSha });
      repository = {
        repositoryId: resolved.repositoryId ?? null,
        provider: resolved.provider,
        // The platform's own clone URL when the repository came from a connection; assembled from
        // the host only for a project's plain repoConfig, which carries no URL of its own.
        cloneUrl: resolved.cloneUrl ?? `https://${baseHost}/${resolved.owner}/${resolved.repo}.git`,
        owner: resolved.owner,
        repo: resolved.repo,
        pathWithNamespace: `${resolved.owner}/${resolved.repo}`,
        baseRef,
        baseSha,
      };
    }
    const proposal = workspace && finalAction.type === 'commit'
      ? await this.workspaceProposal(run, task, workspace, repository)
      : null;
    if (override?.worker.allowedRepositoryIds?.length && repository?.repositoryId
      && !override.worker.allowedRepositoryIds.includes(String(repository.repositoryId))) {
      throw new Error(`Selected executor worker "${override.worker.name}" is not allowed to access this repository`);
    }
    return {
      schemaVersion: 1,
      runId: run.id,
      lineage: { triggerCommentId: run.triggerCommentId, previousRunId: run.previousRunId },
      // Distinct harness keys across the stages — the exact list behind the job's coarse
      // `harnessKey` column ('mixed' in the column ⇒ read this).
      harnessKeys: harnessKeysForStages(stages.map((stage) => stage.agent)),
      repository,
      // Present only for a worker-directory pipeline; the worker runs every stage in `path`.
      workspace,
      proposal,
      task: {
        id: task.id,
        externalId: task.externalId,
        title: task.title,
        description: task.description ?? '',
        tags: task.tags ?? [],
        externalUrl: task.externalUrl,
        // Metadata only — the worker downloads the bytes through its leased attachments endpoint
        // and lays them out beside the working tree. Frozen here like the conversation: a file
        // uploaded after the job was queued belongs to the next run.
        attachments: (await listTaskAttachments(task.id)).map((attachment) => ({
          id: attachment.id,
          fileName: attachment.fileName,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          sha256: attachment.sha256,
        })),
      },
      conversation,
      stages,
      // Scripts to run around the stages, with their values already resolved. The worker exports
      // what it is given and adds only what it alone knows (the directory, which hook, the status).
      hooks: this.buildHooks(run, task, project, stages.length, repository, workspace),
      finalAction: run.pipelineSnapshot.finalAction,
      // Soft amendments (lib/liveComments.ts): tells the worker to ask for remarks between turns.
      liveComments: run.pipelineSnapshot.liveComments === true,
      validation: { commands: [], timeoutSec: 1800 },
      limits: { jobTimeoutSec: 3600, maxOutputBytes: 10485760, maxPatchBytes: MAX_PATCH_BYTES },
    };
  }

  private static async resolveExecutorOverride(override: AgentRunExecutorOverride, projectId: string): Promise<{ acpCommand: string[]; worker: AgentWorker }> {
    if (!override.workerId || !override.executorKey) {
      throw new Error('Executor choice requires both workerId and executorKey');
    }
    const worker = await AgentWorker.findByPk(override.workerId);
    if (!worker || worker.status !== 'active') throw new Error('Selected executor worker is not active');
    if (worker.allowedProjectIds?.length && !worker.allowedProjectIds.includes(projectId)) {
      throw new Error(`Selected executor worker "${worker.name}" is not allowed to access this project`);
    }
    const executor = worker.manualExecutors?.find((item) => item?.key === override.executorKey);
    if (!executor || !Array.isArray(executor.acpCommand) || !executor.acpCommand.length
      || !executor.acpCommand.every((part) => typeof part === 'string' && part.trim())) {
      throw new Error(`Executor "${override.executorKey}" is not configured on worker "${worker.name}"`);
    }
    return { acpCommand: executor.acpCommand, worker };
  }

  /**
   * The `hooks` block of the snapshot, or null when the pipeline declares none.
   *
   * The environment is computed once and shared by both hooks: they run in the same directory on
   * the same run, and a `before` that sees a different `AGENTIZ_BASE_SHA` than `after` would be a
   * bug waiting to be debugged at three in the morning.
   */
  private static buildHooks(
    run: AgentRun,
    task: AgentTask,
    project: AgentProject,
    stageCount: number,
    repository: Record<string, unknown> | null,
    workspace: RunWorkspaceRef | null,
  ): Record<string, unknown> | null {
    const hooks = run.pipelineSnapshot.hooks;
    if (!hooks?.before && !hooks?.after) return null;
    const describe = (hook: PipelineHookDef | undefined) => (hook
      ? {
          interpreter: hook.interpreter,
          script: hook.script,
          timeoutSec: Math.min(hook.timeoutSec ?? DEFAULT_HOOK_TIMEOUT_SEC, MAX_HOOK_TIMEOUT_SEC),
          onFail: hook.onFail ?? 'stop',
        }
      : null);
    return {
      env: buildHookEnv({ run, task, project, stageCount, repository, workspace }),
      before: describe(hooks.before),
      after: describe(hooks.after),
    };
  }

  /**
   * Which branch this run works on, most specific first:
   *
   *   1. `AgentTask.branchRef`      — a branch somebody set on the task itself;
   *   2. tag `branch:<ref>`         — a branch set in the tracker, where there is no such field;
   *   3. `spec.source.branch`       — the pipeline's default;
   *   4. the repository's own default branch;
   *   5. `main`.
   *
   * Steps 1 and 2 are skipped when `source.allowTaskOverride` is explicitly false — that is for a
   * project which must always build from one branch, whatever a task asks for.
   */
  static resolveBaseRef(task: AgentTask, spec: PipelineSpecDef, repositoryDefault?: string | null): string {
    const source = spec.source;
    if (source?.allowTaskOverride !== false) {
      const fromTask = task.branchRef?.trim();
      if (fromTask) return fromTask;
      const fromTag = branchFromTags(task.tags);
      if (fromTag) return fromTag;
    }
    return source?.branch?.trim() || repositoryDefault?.trim() || 'main';
  }

  /**
   * The commit that branch points at right now.
   *
   * A failure here stops the run before the job is queued. Queueing with `baseSha: null` and
   * letting the worker fail on checkout would surface the same mistake five minutes later, in
   * somebody else's context, with a worker-side message instead of "branch X not found in Y".
   */
  private static async resolveBaseSha(
    run: AgentRun,
    task: AgentTask,
    project: AgentProject,
    baseRef: string,
    repository: { owner: string; repo: string },
  ): Promise<string> {
    // Resolved in the repository the code actually comes from, which is not necessarily the task's.
    const provider = await AgentPipelineService.providerForRunCode(run, task, project);
    try {
      return (await provider.resolveRef(baseRef)).sha;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not resolve branch "${baseRef}" in ${repository.owner}/${repository.repo}: ${message}`);
    }
  }

  /**
   * Turns `source.workspace` into the concrete directory the worker will use.
   *
   * Every failure here is a configuration mistake an operator has to see by name — a job pinned to
   * a worker that no longer offers the directory would otherwise sit in the queue forever, because
   * no other worker is allowed to take it.
   *
   * With `path`, the spec names the directory itself and no lookup on the worker record happens —
   * the worker checks the path (and creates it, if `createIfMissing`) when it actually runs the
   * job, because this server does not have that machine's filesystem. With `workspaceKey`, the
   * directory must already be declared via `AgentWorkerRegistryService.setWorkspaces`.
   *
   * Either way the Git grant comes from the worker record, never from the spec: a declared
   * workspace's own `git` block, or one of the worker's `gitPushRoots` covering the path.
   *
   * `specProjectId` is checked against the directory's owner when the operator bound one — the same
   * check the spec editor runs, repeated here because a binding can be added or narrowed long after
   * a spec was saved. Pass null only where no project is in play.
   */
  static async resolveWorkspace(ref: PipelineWorkerWorkspaceDef, specProjectId?: string | null): Promise<RunWorkspaceRef> {
    const worker = await AgentWorker.findByPk(ref.workerId);
    if (!worker) {
      throw new Error(`Pipeline runs in a worker directory, but worker ${ref.workerId} no longer exists`);
    }
    if (worker.status === 'revoked') {
      throw new Error(`Worker "${worker.name}" is revoked, so its directory cannot be used`);
    }
    if (ref.path) {
      const directory = ref.path.trim();
      if (specProjectId) {
        assertWorkspaceOwnership({
          workerName: worker.name, workspaces: worker.workspaces, specProjectId,
          named: `"${directory}"`, ref: { path: directory },
        });
      }
      return {
        workerId: worker.id,
        workerName: worker.name,
        key: null,
        path: directory,
        label: null,
        createIfMissing: !!ref.createIfMissing,
        // Absent means stash: a spec written before this field existed gets the new default too,
        // which is the point — refusing over somebody's forgotten file is what it used to do.
        stashDirty: ref.stashDirty !== false,
        git: worker.gitPushGrant(directory),
      };
    }
    const declared = worker.workspace(ref.workspaceKey!);
    if (!declared) {
      const known = (worker.workspaces ?? []).map((item) => item.key).join(', ') || 'none';
      throw new Error(`Worker "${worker.name}" has no directory "${ref.workspaceKey}" (declared: ${known})`);
    }
    if (!declared.path?.trim()) {
      throw new Error(`Directory "${ref.workspaceKey}" on worker "${worker.name}" has an empty path`);
    }
    const directory = declared.path.trim();
    if (specProjectId) {
      assertWorkspaceOwnership({
        workerName: worker.name, workspaces: worker.workspaces, specProjectId,
        named: `"${declared.key}" (${directory})`, ref: { declared, path: directory },
      });
    }
    return {
      workerId: worker.id,
      workerName: worker.name,
      key: declared.key,
      path: directory,
      label: declared.label ?? null,
      createIfMissing: false,
      stashDirty: ref.stashDirty !== false,
      git: worker.gitPushGrant(directory, declared),
    };
  }

  /** Creates the durable reservation before the first workspace Git job becomes claimable. */
  private static async workspaceProposal(
    run: AgentRun,
    task: AgentTask,
    workspace: RunWorkspaceRef,
    /** Only set when the pipeline pinned a repository; a worker directory does not need one. */
    repository: Record<string, unknown> | null,
  ): Promise<Record<string, unknown>> {
    // The reservation is per directory, so a `path`-named workspace is keyed by the path itself —
    // `setWorkspaces` refuses keys starting with "/", so the two namespaces cannot collide.
    const reservationName = workspace.key ?? workspace.path;
    if (!workspace.git?.pushEnabled) {
      throw new Error(
        `Worker "${workspace.workerName}" does not allow Git push from "${workspace.path}"`
        + ' — add a covering prefix to its Git push roots (or set git.pushEnabled on the declared workspace)',
      );
    }
    const repositoryId = repository?.repositoryId ? String(repository.repositoryId) : null;
    const worker = await AgentWorker.findByPk(workspace.workerId);
    // Same meaning as everywhere else the allowlist is read: empty means "every repository", and a
    // directory with no pinned repository is not restricted by it at all.
    if (!worker?.canClaimRepository(repositoryId)) {
      throw new Error(`Worker "${workspace.workerName}" is not allowed to work on repository ${repositoryId}`);
    }
    if (worker.capabilities?.workspaceGit !== true) {
      throw new Error(`Worker "${workspace.workerName}" has not announced the workspaceGit capability; update and restart it first`);
    }

    let proposal = run.proposalId ? await AgentWorkspaceProposal.findByPk(run.proposalId) : null;
    if (!proposal) {
      const action = run.pipelineSnapshot.finalAction;
      const mode = action.targetBranch?.mode ?? 'current';
      const message = renderTemplate(action.commitMessageTemplate ?? '{{title}}\n\n{{summary}}', {
        taskId: task.id, externalId: task.externalId, title: task.title, summary: '{{summary}}',
      });
      try {
        proposal = await AgentWorkspaceProposal.create({
          projectId: run.projectId,
          taskId: run.taskId,
          repositoryId,
          workerId: workspace.workerId,
          workspaceKey: reservationName,
          workspacePath: workspace.path,
          reservationKey: `${workspace.workerId}:${reservationName}`,
          initialRunId: run.id,
          latestRunId: run.id,
          revision: 1,
          latestDiffId: null,
          baseSha: null,
          baseBranch: null,
          remote: workspace.git.remote,
          remoteUrl: null,
          remoteBaseSha: null,
          expectedTreeSha: null,
          targetMode: mode,
          targetBranch: mode === 'new' ? generateWorkspaceBranch(task.title, action.targetBranch?.prefix) : null,
          commitMessage: message,
          status: 'working',
          decisionActor: null,
          decisionAt: null,
          lastError: null,
          pushedCommitSha: null,
          pushedAt: null,
          rejectedAt: null,
        });
      } catch (error) {
        // Lost the race to a proposal created between the reservation check and here.
        throw new WorkspaceBusyError(`Workspace "${reservationName}" on worker "${workspace.workerName}" is already reserved by another proposal`);
      }
      await run.update({ proposalId: proposal.id, workspaceRevision: 1 });
    } else {
      if (proposal.latestRunId !== run.id || proposal.revision !== run.workspaceRevision) {
        throw new Error(`Run ${run.id} is not the latest revision of workspace proposal ${proposal.id}`);
      }
      await proposal.update({ status: 'working', lastError: null });
    }
    return {
      id: proposal.id,
      revision: proposal.revision,
      baseSha: proposal.baseSha,
      baseBranch: proposal.baseBranch,
      remote: proposal.remote,
      remoteUrl: proposal.remoteUrl,
      remoteBaseSha: proposal.remoteBaseSha,
      expectedTreeSha: proposal.expectedTreeSha,
    };
  }

  /**
   * Freeze the complete thread and prior run results into the worker payload.  A run gets a
   * stable view at queue time: messages written later belong to a later run, not this one.
   */
  static async conversationForRun(run: AgentRun): Promise<RunConversation> {
    const [comments, priorRuns] = await Promise.all([
      AgentTaskComment.findAll({ where: { taskId: run.taskId }, order: [['createdAt', 'ASC']] }),
      AgentRun.findAll({
        where: { taskId: run.taskId },
        order: [['createdAt', 'ASC']],
      }),
    ]);
    const triggerComment = run.triggerCommentId
      ? comments.find((comment) => comment.id === run.triggerCommentId) ?? null
      : null;
    const cutoff = triggerComment
      ? new Date(triggerComment.externalCreatedAt ?? triggerComment.createdAt).getTime()
      : new Date(run.createdAt).getTime();
    const messages = comments
      .filter((comment) => new Date(comment.externalCreatedAt ?? comment.createdAt).getTime() <= cutoff)
      .sort((a, b) => new Date(a.externalCreatedAt ?? a.createdAt).getTime() - new Date(b.externalCreatedAt ?? b.createdAt).getTime())
      .map((comment) => ({
        id: comment.id,
        authorKind: comment.authorKind,
        authorName: comment.authorName,
        body: comment.body,
        createdAt: comment.externalCreatedAt ?? comment.createdAt,
        runId: comment.runId,
      }));
    const primaryPrompt = run.triggerCommentId
      ? messages.find((message) => message.id === run.triggerCommentId) ?? null
      : null;
    const runsBeforeThis = priorRuns.filter((item) => item.id !== run.id && item.createdAt <= run.createdAt);
    const runResults = await Promise.all(runsBeforeThis.map(async (item) => {
      const stages = await AgentStageExecution.findAll({ where: { runId: item.id }, order: [['stageIndex', 'ASC']] });
      return {
        id: item.id,
        previousRunId: item.previousRunId,
        trigger: item.trigger,
        triggerCommentId: item.triggerCommentId,
        status: item.status,
        resultSummary: item.resultSummary,
        errorMessage: item.errorMessage,
        stages: stages.map((stage) => ({ role: stage.role, status: stage.status, output: stage.output, errorMessage: stage.errorMessage })),
      };
    }));
    return { primaryPrompt, messages, priorRuns: runResults };
  }
}
