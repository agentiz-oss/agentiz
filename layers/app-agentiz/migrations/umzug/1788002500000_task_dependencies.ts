import { DataTypes } from 'sequelize';

/**
 * `agentiz_task_dependencies` — «задача ждёт задачу» (models/AgentTaskDependency.ts,
 * services/TaskDependencyService.ts).
 *
 * Only `createTable` and `addIndex`: safe on sqlite (see the note on `changeColumn` in AGENTS.md).
 */
type QI = {
  showAllTables: () => Promise<Array<string | { tableName: string }>>;
  createTable: (table: string, attrs: Record<string, unknown>) => Promise<unknown>;
  dropTable: (table: string) => Promise<unknown>;
  addIndex: (table: string, fields: string[], options?: Record<string, unknown>) => Promise<unknown>;
};

const TABLE = 'agentiz_task_dependencies';

export async function up({ context }: { context: QI }) {
  const tables = (await context.showAllTables()).map((item) => (typeof item === 'string' ? item : item.tableName));
  if (tables.includes(TABLE)) return;
  await context.createTable(TABLE, {
    id: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
    projectId: { type: DataTypes.STRING, allowNull: false },
    taskId: { type: DataTypes.STRING, allowNull: false },
    dependsOnTaskId: { type: DataTypes.STRING, allowNull: false },
    condition: { type: DataTypes.STRING, allowNull: false, defaultValue: 'done' },
    note: { type: DataTypes.TEXT, allowNull: true },
    createdByName: { type: DataTypes.STRING, allowNull: true },
    satisfiedAt: { type: DataTypes.DATE, allowNull: true },
    blockedAt: { type: DataTypes.DATE, allowNull: true },
    blockedReason: { type: DataTypes.TEXT, allowNull: true },
    releasedAt: { type: DataTypes.DATE, allowNull: true },
    createdAt: { type: DataTypes.DATE, allowNull: false },
    updatedAt: { type: DataTypes.DATE, allowNull: false },
  });
  await context.addIndex(TABLE, ['taskId', 'dependsOnTaskId'], { name: 'agentiz_task_dependencies_edge', unique: true });
  await context.addIndex(TABLE, ['taskId'], { name: 'agentiz_task_dependencies_task' });
  await context.addIndex(TABLE, ['dependsOnTaskId'], { name: 'agentiz_task_dependencies_depends_on' });
  await context.addIndex(TABLE, ['projectId'], { name: 'agentiz_task_dependencies_project' });
}

export async function down({ context }: { context: QI }) {
  const tables = (await context.showAllTables()).map((item) => (typeof item === 'string' ? item : item.tableName));
  if (tables.includes(TABLE)) await context.dropTable(TABLE);
}
