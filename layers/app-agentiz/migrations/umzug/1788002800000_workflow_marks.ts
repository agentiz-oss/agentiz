import { DataTypes } from 'sequelize';

type QI = {
  createTable: (name: string, attrs: Record<string, unknown>) => Promise<unknown>;
  addIndex: (table: string, fields: string[], options?: Record<string, unknown>) => Promise<unknown>;
  dropTable: (name: string) => Promise<unknown>;
  showAllTables: () => Promise<Array<string | { tableName?: string }>>;
};

const TABLE = 'agentiz_workflow_marks';

/** Moments a trigger node has already acted on (capacity-window points), kept across restarts. */
export const up = async ({ context }: { context: QI }): Promise<void> => {
  const tables = (await context.showAllTables()).map((item) => (typeof item === 'string' ? item : item.tableName));
  if (tables.includes(TABLE)) return;
  await context.createTable(TABLE, {
    id: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
    specId: { type: DataTypes.STRING, allowNull: false },
    nodeId: { type: DataTypes.STRING, allowNull: false },
    name: { type: DataTypes.STRING, allowNull: false },
    at: { type: DataTypes.DATE, allowNull: false },
    createdAt: { type: DataTypes.DATE, allowNull: false },
  });
  await context.addIndex(TABLE, ['specId', 'nodeId', 'name', 'at'], { name: 'agentiz_workflow_marks_lookup' });
};

export const down = async ({ context }: { context: QI }): Promise<void> => {
  await context.dropTable(TABLE);
};
