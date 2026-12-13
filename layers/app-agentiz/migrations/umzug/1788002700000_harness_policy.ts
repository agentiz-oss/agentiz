import type { QueryInterface } from 'sequelize';
import { DataTypes } from 'sequelize';

const PROJECTS = 'agentiz_projects';

/**
 * `agentiz_projects.harnessPolicy` — the project's own logic for choosing a harness (Claude, Codex,
 * …) when a stage does not pin one. Nullable, nothing backfilled: a project without a policy runs
 * every role on its own `config.acpCommand`, exactly as before. The role-side half
 * (`config.harnesses`) and the stage-side half (`stages[].harness`) live inside JSON columns that
 * already exist and need no migration.
 *
 * `addColumn` only (safe on sqlite, see AGENTS.md); the down path drops nothing on sqlite.
 */
export const up = async ({ context: queryInterface }: { context: QueryInterface }): Promise<void> => {
  const columns = await queryInterface.describeTable(PROJECTS);
  if (columns.harnessPolicy) return;
  await queryInterface.addColumn(PROJECTS, 'harnessPolicy', { type: DataTypes.JSONB, allowNull: true });
};

export const down = async ({ context: queryInterface }: { context: QueryInterface }): Promise<void> => {
  if (queryInterface.sequelize.getDialect() === 'sqlite') return;
  await queryInterface.removeColumn(PROJECTS, 'harnessPolicy');
};
