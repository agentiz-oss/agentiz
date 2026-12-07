import { randomUUID } from 'crypto';
import { CreationOptional, InferAttributes, InferCreationAttributes } from 'sequelize';
import { Column, DataType, Default, Index, Model, Table } from 'sequelize-typescript';

export type WorkflowVariableType = 'number' | 'text' | 'boolean' | 'action';

/** What an `action` variable fires: one trigger node of one workflow of the same project. */
export interface WorkflowVariableAction {
  specId: string;
  nodeId: string;
}

/**
 * One knob of a project's workflows: a value a graph reads as `{{vars.<key>}}` in a node's config,
 * or (type `action`) a trigger a person or an agent may fire by name.
 *
 * It exists so that "публикуй через 10 минут, а не через час" is a change of one value rather than
 * an edit of a graph — and so that an agent asked that in a chat can do it within bounds somebody
 * set (`min`/`max`, `agentWritable`) without being able to rewrite the flow. The engine resolves
 * the reference right before a node runs (`WorkflowHost.resolveConfig`, see
 * `lib/workflow/variables.ts`), so a change applies to the next tick with no restart.
 */
@Table({ tableName: 'agentiz_workflow_variables', timestamps: true })
export class AgentWorkflowVariable extends Model<
  InferAttributes<AgentWorkflowVariable>,
  InferCreationAttributes<AgentWorkflowVariable>
> {
  @Default(() => randomUUID())
  @Column({ type: DataType.STRING, primaryKey: true })
  declare id: CreationOptional<string>;

  @Index({ name: 'agentiz_workflow_variables_project_key', unique: true })
  @Column({ type: DataType.STRING, allowNull: false })
  declare projectId: string;

  /** `[a-zA-Z][a-zA-Z0-9_]*` — what `{{vars.<key>}}` names. */
  @Index({ name: 'agentiz_workflow_variables_project_key', unique: true })
  @Column({ type: DataType.STRING, allowNull: false })
  declare key: string;

  @Column({ type: DataType.STRING, allowNull: false })
  declare type: WorkflowVariableType;

  /** number / string / boolean, or `{specId, nodeId}` for an action. */
  @Column({ type: DataType.JSONB, allowNull: true })
  declare value: unknown;

  @Column({ type: DataType.STRING, allowNull: false, defaultValue: '' })
  declare label: CreationOptional<string>;

  /** What the knob does, in the words an agent reads before changing it. */
  @Column({ type: DataType.TEXT, allowNull: true })
  declare description: CreationOptional<string | null>;

  @Column({ type: DataType.FLOAT, allowNull: true })
  declare min: CreationOptional<number | null>;

  @Column({ type: DataType.FLOAT, allowNull: true })
  declare max: CreationOptional<number | null>;

  /** Whether a run's agent (Agent API) may change or fire it. Defining one is the administrator's. */
  @Default(true)
  @Column({ type: DataType.BOOLEAN, allowNull: false, defaultValue: true })
  declare agentWritable: CreationOptional<boolean>;

  /** Who wrote the current value: `mcp`, `agent:<runId>`, … */
  @Column({ type: DataType.STRING, allowNull: true })
  declare updatedBy: CreationOptional<string | null>;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare createdAt: CreationOptional<Date>;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare updatedAt: CreationOptional<Date>;
}
