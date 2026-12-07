import type { ModelAttributeColumnOptions, QueryInterface } from 'sequelize';
import { DataTypes } from 'sequelize';

const APPROVALS = 'agentiz_approval_requests';
const TASKS = 'agentiz_tasks';

/**
 * A structured request to a person (question, options, who asks, what may be attached to the
 * answer) on the approval row, and who made a task when it was not a person.
 *
 * Every column is nullable and nothing is backfilled: an approval written before this reads as the
 * old «Принять / Отклонить», a task as made by a person — byte-identical to before.
 *
 * `addColumn` only (see migrations/migrationSchema.test.ts for why not `changeColumn` on sqlite);
 * the down path therefore drops nothing on sqlite.
 */
const APPROVAL_COLUMNS: Array<[string, ModelAttributeColumnOptions]> = [
  ['category', { type: DataTypes.STRING, allowNull: true }],
  ['askedBy', { type: DataTypes.STRING, allowNull: true }],
  ['question', { type: DataTypes.TEXT, allowNull: true }],
  ['options', { type: DataTypes.JSONB, allowNull: true }],
  ['answerKinds', { type: DataTypes.JSONB, allowNull: true }],
  ['requestedByRunId', { type: DataTypes.STRING, allowNull: true }],
  ['answerOption', { type: DataTypes.STRING, allowNull: true }],
  ['answerAttachmentIds', { type: DataTypes.JSONB, allowNull: true }],
];

export const up = async ({ context: queryInterface }: { context: QueryInterface }): Promise<void> => {
  const approvals = await queryInterface.describeTable(APPROVALS);
  for (const [name, options] of APPROVAL_COLUMNS) {
    if (approvals[name]) continue;
    await queryInterface.addColumn(APPROVALS, name, options);
  }
  const tasks = await queryInterface.describeTable(TASKS);
  if (!tasks.createdBy) {
    await queryInterface.addColumn(TASKS, 'createdBy', { type: DataTypes.STRING, allowNull: true });
  }
};

export const down = async ({ context: queryInterface }: { context: QueryInterface }): Promise<void> => {
  if (queryInterface.sequelize.getDialect() === 'sqlite') return;
  await queryInterface.removeColumn(TASKS, 'createdBy');
  for (const [name] of [...APPROVAL_COLUMNS].reverse()) {
    await queryInterface.removeColumn(APPROVALS, name);
  }
};
