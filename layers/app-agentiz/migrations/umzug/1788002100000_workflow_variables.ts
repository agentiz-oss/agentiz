import { DataTypes } from 'sequelize';

type QI = {
  createTable: (name: string, attrs: Record<string, unknown>) => Promise<unknown>;
  addIndex: (table: string, fields: string[], options?: Record<string, unknown>) => Promise<unknown>;
  dropTable: (name: string) => Promise<unknown>;
};

const TABLE = 'agentiz_workflow_variables';

/** Knobs of a project's workflows, read by node configs as `{{vars.<key>}}`. */
export const up = async ({ context }: { context: QI }): Promise<void> => {
  await context.createTable(TABLE, {
    id: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
    projectId: { type: DataTypes.STRING, allowNull: false },
    key: { type: DataTypes.STRING, allowNull: false },
    type: { type: DataTypes.STRING, allowNull: false },
    value: { type: DataTypes.JSONB, allowNull: true },
    label: { type: DataTypes.STRING, allowNull: false, defaultValue: '' },
    description: { type: DataTypes.TEXT, allowNull: true },
    min: { type: DataTypes.FLOAT, allowNull: true },
    max: { type: DataTypes.FLOAT, allowNull: true },
    agentWritable: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    updatedBy: { type: DataTypes.STRING, allowNull: true },
    createdAt: { type: DataTypes.DATE, allowNull: false },
    updatedAt: { type: DataTypes.DATE, allowNull: false },
  });
  await context.addIndex(TABLE, ['projectId', 'key'], { name: 'agentiz_workflow_variables_project_key', unique: true });
};

export const down = async ({ context }: { context: QI }): Promise<void> => {
  await context.dropTable(TABLE);
};
