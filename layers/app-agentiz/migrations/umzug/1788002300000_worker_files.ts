import type { ModelAttributeColumnOptions, QueryInterface } from 'sequelize';
import { DataTypes } from 'sequelize';

const ATTACHMENTS = 'agentiz_task_attachments';

/**
 * Task attachments whose bytes live on a worker and are pulled on demand (lib/workerFiles.ts).
 *
 * Every column is nullable and nothing is backfilled: an attachment uploaded before this reads as
 * an ordinary upload, byte-identical to before. `addColumn` only (migrations/migrationSchema.test.ts
 * explains why not `changeColumn` on sqlite); the down path therefore drops nothing on sqlite.
 */
const COLUMNS: Array<[string, ModelAttributeColumnOptions]> = [
  ['source', { type: DataTypes.STRING, allowNull: true }],
  ['workerId', { type: DataTypes.STRING, allowNull: true }],
  ['workerRoot', { type: DataTypes.TEXT, allowNull: true }],
  ['workerPath', { type: DataTypes.TEXT, allowNull: true }],
  ['fetchState', { type: DataTypes.STRING, allowNull: true }],
  ['fetchRequestedAt', { type: DataTypes.DATE, allowNull: true }],
  ['fetchError', { type: DataTypes.TEXT, allowNull: true }],
  ['cachedUntil', { type: DataTypes.DATE, allowNull: true }],
];

export const up = async ({ context: queryInterface }: { context: QueryInterface }): Promise<void> => {
  const table = await queryInterface.describeTable(ATTACHMENTS);
  for (const [name, options] of COLUMNS) {
    if (table[name]) continue;
    await queryInterface.addColumn(ATTACHMENTS, name, options);
  }
};

export const down = async ({ context: queryInterface }: { context: QueryInterface }): Promise<void> => {
  if (queryInterface.sequelize.getDialect() === 'sqlite') return;
  for (const [name] of [...COLUMNS].reverse()) {
    await queryInterface.removeColumn(ATTACHMENTS, name);
  }
};
