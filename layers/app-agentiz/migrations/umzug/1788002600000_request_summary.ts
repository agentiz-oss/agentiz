import type { QueryInterface } from 'sequelize';
import { DataTypes } from 'sequelize';

const APPROVALS = 'agentiz_approval_requests';

/**
 * `agentiz_approval_requests.summary` — the short retelling of a request's question that the inbox
 * shows first (`POST /requests` `summary`, ≤ 2000 characters). Nullable, nothing backfilled: a
 * request written before this has only its question, exactly as before.
 *
 * `addColumn` only (safe on sqlite, see AGENTS.md); the down path drops nothing on sqlite.
 */
export const up = async ({ context: queryInterface }: { context: QueryInterface }): Promise<void> => {
  const columns = await queryInterface.describeTable(APPROVALS);
  if (columns.summary) return;
  await queryInterface.addColumn(APPROVALS, 'summary', { type: DataTypes.TEXT, allowNull: true });
};

export const down = async ({ context: queryInterface }: { context: QueryInterface }): Promise<void> => {
  if (queryInterface.sequelize.getDialect() === 'sqlite') return;
  await queryInterface.removeColumn(APPROVALS, 'summary');
};
