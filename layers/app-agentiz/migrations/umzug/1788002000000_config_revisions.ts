import { DataTypes } from 'sequelize';

type QI = {
  createTable: (name: string, attrs: Record<string, unknown>) => Promise<unknown>;
  addIndex: (table: string, fields: string[], options?: Record<string, unknown>) => Promise<unknown>;
  dropTable: (name: string) => Promise<unknown>;
};

const TABLE = 'agentiz_config_revisions';

/** History of configuration changes made or proposed through the director level of the Agent API. */
export const up = async ({ context }: { context: QI }): Promise<void> => {
  await context.createTable(TABLE, {
    id: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
    projectId: { type: DataTypes.STRING, allowNull: false },
    entity: { type: DataTypes.STRING, allowNull: false },
    entityId: { type: DataTypes.STRING, allowNull: true },
    operation: { type: DataTypes.STRING, allowNull: false },
    status: { type: DataTypes.STRING, allowNull: false },
    before: { type: DataTypes.JSONB, allowNull: true },
    after: { type: DataTypes.JSONB, allowNull: true },
    payload: { type: DataTypes.JSONB, allowNull: true },
    reasons: { type: DataTypes.JSONB, allowNull: true },
    comment: { type: DataTypes.TEXT, allowNull: true },
    runId: { type: DataTypes.STRING, allowNull: true },
    proposalTaskId: { type: DataTypes.STRING, allowNull: true },
    actor: { type: DataTypes.STRING, allowNull: false },
    createdAt: { type: DataTypes.DATE, allowNull: false },
    updatedAt: { type: DataTypes.DATE, allowNull: false },
  });
  await context.addIndex(TABLE, ['projectId', 'createdAt'], { name: 'agentiz_config_revisions_project_idx' });
  await context.addIndex(TABLE, ['proposalTaskId'], { name: 'agentiz_config_revisions_proposal_idx' });
};

export const down = async ({ context }: { context: QI }): Promise<void> => {
  await context.dropTable(TABLE);
};
