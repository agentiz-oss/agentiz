import { randomUUID } from 'crypto';
import { CreationOptional, InferAttributes, InferCreationAttributes } from 'sequelize';
import { Column, DataType, Default, Index, Model, Table } from 'sequelize-typescript';

/**
 * «Эта точка уже сработала»: one row per moment a trigger node has acted on.
 *
 * The capacity-window trigger (`agentiz.capacity.window`) decides by polling, so it will see the
 * same moment on many ticks — and again after a restart of the server. The engine's own data store
 * is in memory, so «already fired» has to live in the database, or a restart inside the allowance
 * would start the same standup twice. Rows are tiny and old ones are pruned by the trigger.
 */
@Table({ tableName: 'agentiz_workflow_marks', timestamps: true, updatedAt: false })
export class AgentWorkflowMark extends Model<
  InferAttributes<AgentWorkflowMark>,
  InferCreationAttributes<AgentWorkflowMark>
> {
  @Default(() => randomUUID())
  @Column({ type: DataType.STRING, primaryKey: true })
  declare id: CreationOptional<string>;

  @Index({ name: 'agentiz_workflow_marks_lookup' })
  @Column({ type: DataType.STRING, allowNull: false })
  declare specId: string;

  @Index({ name: 'agentiz_workflow_marks_lookup' })
  @Column({ type: DataType.STRING, allowNull: false })
  declare nodeId: string;

  /** What fired: the point name (`start`, `mid`, `reopen`) plus the subscription, so a switch of harness does not collide. */
  @Index({ name: 'agentiz_workflow_marks_lookup' })
  @Column({ type: DataType.STRING, allowNull: false })
  declare name: string;

  /** The moment the point belongs to (not the moment it fired). */
  @Index({ name: 'agentiz_workflow_marks_lookup' })
  @Column({ type: DataType.DATE, allowNull: false })
  declare at: Date;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare createdAt: CreationOptional<Date>;
}
