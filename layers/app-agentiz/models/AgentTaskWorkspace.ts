import { randomUUID } from 'crypto';
import { CreationOptional, InferAttributes, InferCreationAttributes } from 'sequelize';
import { Column, DataType, Default, Index, Model, Table } from 'sequelize-typescript';

export type AgentTaskWorkspaceStatus = 'active' | 'removal_queued' | 'removed' | 'remove_failed';

/**
 * A worker directory that belongs to **one task** (`source.workspace.perTask` in a pipeline spec):
 * cloned from the role's own directory into `<worker root>/<key>--<task>` on the first run of the
 * task, reused by every later run of it, and removed once the pull request it produced is merged
 * (`AgentTaskWorkspaceService`, long form: `docs/guides/worker-workspaces.md`).
 *
 * A row of its own rather than a reading of proposals: a task's directory outlives every proposal
 * made in it (one per round of rework), and the thing that ends it — the merge — happens on the
 * hosting platform long after the last proposal was pushed.
 */
@Table({ tableName: 'agentiz_task_workspaces', timestamps: true })
export class AgentTaskWorkspace extends Model<InferAttributes<AgentTaskWorkspace>, InferCreationAttributes<AgentTaskWorkspace>> {
  @Default(() => randomUUID())
  @Column({ type: DataType.STRING, primaryKey: true })
  declare id: CreationOptional<string>;

  @Column({ type: DataType.STRING, allowNull: false })
  declare projectId: string;

  @Index('agentiz_task_workspaces_task')
  @Column({ type: DataType.STRING, allowNull: false })
  declare taskId: string;

  @Index({ name: 'agentiz_task_workspaces_worker_path', unique: true })
  @Column({ type: DataType.STRING, allowNull: false })
  declare workerId: string;

  /** The task's own directory. */
  @Index({ name: 'agentiz_task_workspaces_worker_path', unique: true })
  @Column({ type: DataType.STRING, allowNull: false })
  declare path: string;

  /** The role directory it was cloned from — never removed by anything here. */
  @Column({ type: DataType.STRING, allowNull: false })
  declare basePath: string;

  /** The last run in it; a removal job hangs off this run (a job needs one). */
  @Column({ type: DataType.STRING, allowNull: false })
  declare lastRunId: string;

  @Index('agentiz_task_workspaces_status')
  @Default('active')
  @Column({ type: DataType.STRING, allowNull: false, defaultValue: 'active' })
  declare status: CreationOptional<AgentTaskWorkspaceStatus>;

  /** Filled when the server opened a pull request from this directory's branch. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare repositoryId: CreationOptional<string | null>;

  @Column({ type: DataType.STRING, allowNull: true })
  declare pullRequestNumber: CreationOptional<string | null>;

  @Column({ type: DataType.STRING, allowNull: true })
  declare pullRequestUrl: CreationOptional<string | null>;

  @Column({ type: DataType.STRING, allowNull: true })
  declare branch: CreationOptional<string | null>;

  /** What the worker last pushed from here; the removal refuses a directory whose HEAD moved past it. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare pushedCommitSha: CreationOptional<string | null>;

  @Column({ type: DataType.DATE, allowNull: true })
  declare checkedAt: CreationOptional<Date | null>;

  @Column({ type: DataType.DATE, allowNull: true })
  declare mergedAt: CreationOptional<Date | null>;

  @Column({ type: DataType.DATE, allowNull: true })
  declare removedAt: CreationOptional<Date | null>;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare lastError: CreationOptional<string | null>;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare createdAt: CreationOptional<Date>;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare updatedAt: CreationOptional<Date>;
}
