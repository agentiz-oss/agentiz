import { Table, Column, Model, DataType, BelongsTo, HasMany, ForeignKey, Default, AfterCreate, AfterUpdate } from 'sequelize-typescript';
import { InferAttributes, InferCreationAttributes, CreationOptional } from 'sequelize';
import { randomUUID } from 'crypto';
import { AdminizerField, AdminizerModel } from '@nodeknit/app-adminizer';
import { AgentProject } from './AgentProject';
import { PipelineSpec } from './PipelineSpec';
import { AgentRun } from './AgentRun';
import { AgentTaskComment } from './AgentTaskComment';
import type { AgentTaskPriority, AgentTaskStatus } from '../types/agentiz';
import {
  AGENTIZ_TASK_CREATED,
  AGENTIZ_TASK_UPDATED,
  emitAgentizEvent,
  taskEventPayload,
} from '../lib/workflow/events';

/**
 * Fields whose change is worth waking a workflow for. Status is deliberately absent: a run moves
 * it constantly, so listening to it would make every pipeline start an event, and a flow that
 * starts pipelines would feed itself.
 */
const WORKFLOW_WATCHED_FIELDS = ['title', 'description', 'tags'];

/**
 * A task pulled from the external tracker (GitHub/GitLab issue) and mirrored locally so we can
 * track our own pipeline lifecycle (`status`) separately from the tracker's own state
 * (`externalStatus`). See services/GitSyncService for the upsert logic.
 */
@AdminizerModel({
  model: 'AgentTask',
  title: 'Agentiz Tasks',
  icon: 'task_alt',
  navbar: {
    visible: true,
    section: 'Agentiz',
  },
})
@Table({ tableName: 'agentiz_tasks', timestamps: true })
export class AgentTask extends Model<InferAttributes<AgentTask>, InferCreationAttributes<AgentTask>> {
  @Default(() => randomUUID())
  @Column({ type: DataType.STRING, primaryKey: true })
  declare id: CreationOptional<string>;

  @ForeignKey(() => AgentProject)
  @Column({ type: DataType.STRING, allowNull: false })
  declare projectId: string;

  @AdminizerField({ title: 'External ID', required: true, views: { list: true, add: false, edit: false } })
  @Column({ type: DataType.STRING, allowNull: false })
  declare externalId: string;

  @AdminizerField({ title: 'External URL', views: { list: true, add: false, edit: false } })
  @Column({ type: DataType.STRING, allowNull: true })
  declare externalUrl: string | null;

  @AdminizerField({ title: 'Title', required: true, views: { list: true, add: true, edit: true } })
  @Column({ type: DataType.STRING, allowNull: false })
  declare title: string;

  @AdminizerField({ title: 'Description', type: 'longtext', views: { list: false, add: true, edit: true } })
  @Column({ type: DataType.TEXT, allowNull: true })
  declare description: string | null;

  @AdminizerField({ title: 'Tags', type: 'jsoneditor', tooltip: 'Labels from the tracker, matched against PipelineSpec.matchTags', views: { list: true, add: true, edit: true } })
  @Column({ type: DataType.JSONB, allowNull: true })
  declare tags: string[] | null;

  /**
   * Which branch this task is worked on. A person's decision, not a property of the upstream issue,
   * so no synchroniser ever writes it — see GitSyncService/GitlabIssueSyncService, which list the
   * fields they overwrite explicitly.
   */
  @AdminizerField({
    title: 'Branch',
    tooltip: 'Ветка, с которой работать по этой задаче. Пусто = ветка из пайплайна или default репозитория.',
    views: { list: false, add: true, edit: true },
  })
  @Column({ type: DataType.STRING, allowNull: true })
  declare branchRef: string | null;

  @AdminizerField({ title: 'External Status', views: { list: true, add: false, edit: false } })
  @Column({ type: DataType.STRING, allowNull: true })
  declare externalStatus: string | null;

  @AdminizerField({
    title: 'Pipeline Status',
    type: 'select',
    isIn: {
      new: 'New',
      queued: 'Queued',
      running: 'Running',
      waiting_input: 'Waiting input',
      waiting_review: 'Waiting review',
      done: 'Done',
      failed: 'Failed',
      cancelled: 'Cancelled',
      ignored: 'Ignored',
    },
    views: { list: true, add: false, edit: true },
  })
  @Default('new')
  @Column({
    type: DataType.ENUM('new', 'queued', 'running', 'waiting_input', 'waiting_review', 'done', 'failed', 'cancelled', 'ignored'),
    allowNull: false,
    defaultValue: 'new',
  })
  declare status: AgentTaskStatus;

  @AdminizerField({
    title: 'Priority',
    type: 'select',
    isIn: { low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent' },
    views: { list: true, add: true, edit: true },
  })
  @Default('normal')
  @Column({
    type: DataType.ENUM('low', 'normal', 'high', 'urgent'),
    allowNull: false,
    defaultValue: 'normal',
  })
  declare priority: CreationOptional<AgentTaskPriority>;

  /** UserAP id of whoever owns the task in the built-in tracker. */
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare assigneeId: number | null;

  /**
   * Which task manager this task was mirrored from. `sourceId` points at the AgentTaskSource row
   * when the generic mechanism produced it; `sourceType` is the adapter key (github/gitlab/jira)
   * and survives even when that row is deleted, so the task list can always name its origin.
   * Both are null for a task created by hand in Agentiz.
   */
  @Column({ type: DataType.STRING, allowNull: true })
  declare sourceId: string | null;

  @AdminizerField({ title: 'Source', views: { list: true, add: false, edit: false } })
  @Column({ type: DataType.STRING, allowNull: true })
  declare sourceType: string | null;

  /** Human label of the origin ("GitHub Issues · nodeknit/demo-repo"), denormalized for the list. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare sourceName: string | null;

  @ForeignKey(() => PipelineSpec)
  @Column({ type: DataType.STRING, allowNull: true })
  declare pipelineSpecId: string | null;

  @AdminizerField({ title: 'Raw payload', type: 'jsoneditor', views: { list: false, add: false, edit: false } })
  @Column({ type: DataType.JSONB, allowNull: true })
  declare raw: Record<string, unknown> | null;

  @Column({ type: DataType.DATE, allowNull: true })
  declare lastSyncedAt: Date | null;

  /**
   * Where the workflow says the task stands, in the words of whoever drew the graph — «ждём
   * тестировщика», «на доработке», «в релизе». Free text on purpose: `status` above is the
   * pipeline's ENUM and belongs to the pipeline, while this is the customer's language and must
   * be able to say something the pipeline has no state for.
   *
   * Written by the `agentiz.task.status` node and read by the task card in the panel, the mobile
   * `GET /tasks/:id` and MCP. Deliberately **not** in `WORKFLOW_WATCHED_FIELDS`: a flow that wrote
   * its own status would otherwise wake its own `task.updated` trigger and feed itself.
   */
  @Column({ type: DataType.STRING, allowNull: true })
  declare workflowStatus: string | null;

  @Column({ type: DataType.DATE, allowNull: true })
  declare workflowStatusAt: Date | null;

  /**
   * The workflow run that currently owns this task, or NULL when none does.
   *
   * Maintained by the run store (`lib/workflow/runStore.ts`), the one place every workflow-run
   * transition passes through, so it cannot drift from the engine's own state. It is what makes
   * "у задачи один хозяин" enforceable: while a flow owns the task, `runForHumanComment` must not
   * start a second, spec-resolved run alongside it (see AgentPipelineService).
   */
  @Column({ type: DataType.STRING, allowNull: true })
  declare currentWorkflowRunId: string | null;

  /**
   * Who made this task, when it was not a person: `agent` (a run through the Agent API — a
   * director filing work for its sub-agents) or `flow` (a workflow node). NULL means a person, a
   * tracker or "written before the column existed" — all three behave exactly as before.
   *
   * What it decides: the routine events of a machine-made task (a run finished, failed, pushed)
   * go to the project's feed and the hourly digest instead of waking anybody one by one, and its
   * failed run is not a reminder in somebody's inbox (`lib/notifications/machineTasks.ts`).
   */
  @Column({ type: DataType.STRING, allowNull: true })
  declare createdBy: CreationOptional<'agent' | 'flow' | null>;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare createdAt: Date;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare updatedAt: Date;

  @AdminizerField({ title: 'Project', required: true, views: { list: true, add: true, edit: true } })
  @BelongsTo(() => AgentProject, 'projectId')
  declare project: AgentProject;

  @BelongsTo(() => PipelineSpec, 'pipelineSpecId')
  declare pipelineSpec: PipelineSpec | null;

  @HasMany(() => AgentRun, 'taskId')
  declare runs: AgentRun[];

  @HasMany(() => AgentTaskComment, 'taskId')
  declare comments: AgentTaskComment[];

  /**
   * "A task arrived" as an event on the app-manager emitter — the entry point of every workflow
   * that reacts to tasks (see lib/workflow/events.ts).
   *
   * On the model rather than at the call sites because there are four of them (tracker sync,
   * generic task-source sync, the panel/MCP `AgentTaskService.create`, the mobile API) and a fifth
   * would silently not fire. The same caveat as the `run.succeeded` hook applies: a bulk
   * `AgentTask.bulkCreate` / `AgentTask.update({...}, { where })` bypasses instance hooks, so
   * anything writing tasks that way has to emit for itself.
   */
  @AfterCreate
  static emitWorkflowCreated(task: AgentTask, options?: { transaction?: { afterCommit?: (fn: () => void) => void } | null }): void {
    // Created inside a transaction (a task together with what it waits for —
    // TaskDependencyService): a listener that looks the task up must find it **and** its edges, so
    // the event waits for the commit. Outside a transaction this is the same immediate emit as ever.
    const emit = () => emitAgentizEvent(AGENTIZ_TASK_CREATED, taskEventPayload(task));
    if (options?.transaction?.afterCommit) options.transaction.afterCommit(emit);
    else emit();
  }

  @AfterUpdate
  static emitWorkflowUpdated(task: AgentTask): void {
    const all = (task.changed() || []).map(String);
    // A status move may be exactly what another task waits for. Not a workflow event (see
    // WORKFLOW_WATCHED_FIELDS) — the dependency service judges the edges and, when the last one is
    // met, emits `agentiz.task.released` itself. Detached and lazy-imported: the model must not
    // import a service, and a failed check is caught by the service's minute sweep.
    if (all.includes('status')) {
      const taskId = task.id;
      setImmediate(() => {
        import('../services/TaskDependencyService')
          .then(({ TaskDependencyService }) => TaskDependencyService.onTaskChanged(taskId))
          .catch((error) => console.error(`[AppAgentiz] dependency check after task ${taskId} changed failed:`, error));
      });
    }
    const changed = all.filter((field) => WORKFLOW_WATCHED_FIELDS.includes(field));
    if (changed.length === 0) return;
    emitAgentizEvent(AGENTIZ_TASK_UPDATED, { ...taskEventPayload(task), changed });
  }
}
