import { randomUUID } from 'crypto';
import { CreationOptional, InferAttributes, InferCreationAttributes } from 'sequelize';
import { Column, DataType, Default, Model, Table } from 'sequelize-typescript';

export type ConfigEntity = 'role' | 'pipelineSpec' | 'workflow';
export type ConfigOperation = 'create' | 'update' | 'activate' | 'deactivate' | 'delete' | 'rollback';
/** applied — in force; proposed — waits for the board; rejected — the board said no. */
export type ConfigRevisionStatus = 'applied' | 'proposed' | 'rejected' | 'failed';

/**
 * One change of a project's configuration — a role, a pipeline spec or a workflow — made through
 * the director level of the Agent API, or proposed there and decided by the board.
 *
 * `before`/`after` are whole records (role fields, spec document, workflow graph), so a rollback is
 * "write `before` back" and a reader sees the change without a second lookup. `payload` is what a
 * *proposal* asks to apply; it is what ConfigChangeService runs once the approval is granted.
 */
@Table({ tableName: 'agentiz_config_revisions', timestamps: true })
export class AgentConfigRevision extends Model<
  InferAttributes<AgentConfigRevision>,
  InferCreationAttributes<AgentConfigRevision>
> {
  @Default(() => randomUUID())
  @Column({ type: DataType.STRING, primaryKey: true })
  declare id: CreationOptional<string>;

  @Column({ type: DataType.STRING, allowNull: false })
  declare projectId: string;

  @Column({ type: DataType.STRING, allowNull: false })
  declare entity: ConfigEntity;

  @Column({ type: DataType.STRING, allowNull: true })
  declare entityId: string | null;

  @Column({ type: DataType.STRING, allowNull: false })
  declare operation: ConfigOperation;

  @Column({ type: DataType.STRING, allowNull: false })
  declare status: ConfigRevisionStatus;

  @Column({ type: DataType.JSONB, allowNull: true })
  declare before: Record<string, unknown> | null;

  @Column({ type: DataType.JSONB, allowNull: true })
  declare after: Record<string, unknown> | null;

  @Column({ type: DataType.JSONB, allowNull: true })
  declare payload: Record<string, unknown> | null;

  /** Why the guard asked for the board, for a proposal. */
  @Column({ type: DataType.JSONB, allowNull: true })
  declare reasons: string[] | null;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare comment: string | null;

  @Column({ type: DataType.STRING, allowNull: true })
  declare runId: string | null;

  /** The board:decision task a proposal was filed as. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare proposalTaskId: string | null;

  @Column({ type: DataType.STRING, allowNull: false })
  declare actor: string;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare createdAt: CreationOptional<Date>;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare updatedAt: CreationOptional<Date>;
}
