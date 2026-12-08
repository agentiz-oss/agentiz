import { randomUUID } from 'crypto';
import { CreationOptional, InferAttributes, InferCreationAttributes } from 'sequelize';
import { Column, DataType, Default, Index, Model, Table } from 'sequelize-typescript';

/**
 * When a dependency counts as met.
 *
 * - `done` — the task it waits for reached `done` (accepted; for a request to people: answered).
 * - `settled` — that task is closed in any way: `done`, `cancelled` or `ignored`.
 * - `approved` — that task is a request to people (`human:request`) and the answer was «да»; any
 *   other answer blocks. For an ordinary task it means the same as `done`.
 */
export type TaskDependencyCondition = 'done' | 'settled' | 'approved';

export const TASK_DEPENDENCY_CONDITIONS: TaskDependencyCondition[] = ['done', 'settled', 'approved'];

/**
 * «Задача `taskId` ждёт задачу `dependsOnTaskId`» — one edge of a project's task graph.
 *
 * The task that waits is not started by any `agentiz.task.trigger` while one of its edges is not
 * met, and is started — through the `agentiz.task.released` event, so through the project's own
 * graph with its review and save stages — the moment the last one is (TaskDependencyService).
 *
 * State is three columns rather than an enum so that the two facts a person asks about — «с каких
 * пор выполнено» and «почему встало» — are both dated:
 * - waiting: `satisfiedAt` and `blockedAt` empty;
 * - met: `satisfiedAt` set;
 * - blocked: `blockedAt` + `blockedReason` set — the task it waits for was cancelled, or the board
 *   said «нет». Re-checked on every change, so a blocked edge comes back if that task is reopened
 *   and done after all.
 *
 * `releasedAt` is the "started once" latch: set on all edges of a task in one conditional UPDATE
 * when the last one is met, so two checks racing cannot emit `released` twice.
 */
@Table({ tableName: 'agentiz_task_dependencies', timestamps: true })
export class AgentTaskDependency extends Model<
  InferAttributes<AgentTaskDependency>,
  InferCreationAttributes<AgentTaskDependency>
> {
  @Default(() => randomUUID())
  @Column({ type: DataType.STRING, primaryKey: true })
  declare id: CreationOptional<string>;

  @Column({ type: DataType.STRING, allowNull: false })
  declare projectId: string;

  /** The task that waits. */
  @Index('agentiz_task_dependencies_task')
  @Column({ type: DataType.STRING, allowNull: false })
  declare taskId: string;

  /** The task it waits for. */
  @Index('agentiz_task_dependencies_depends_on')
  @Column({ type: DataType.STRING, allowNull: false })
  declare dependsOnTaskId: string;

  @Default('done')
  @Column({ type: DataType.STRING, allowNull: false, defaultValue: 'done' })
  declare condition: CreationOptional<TaskDependencyCondition>;

  /** Why — one line from whoever set it, shown beside the edge. */
  @Column({ type: DataType.TEXT, allowNull: true })
  declare note: CreationOptional<string | null>;

  /** `agent:director`, a person's name — who drew the edge. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare createdByName: CreationOptional<string | null>;

  @Column({ type: DataType.DATE, allowNull: true })
  declare satisfiedAt: CreationOptional<Date | null>;

  @Column({ type: DataType.DATE, allowNull: true })
  declare blockedAt: CreationOptional<Date | null>;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare blockedReason: CreationOptional<string | null>;

  @Column({ type: DataType.DATE, allowNull: true })
  declare releasedAt: CreationOptional<Date | null>;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare createdAt: CreationOptional<Date>;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare updatedAt: CreationOptional<Date>;
}
