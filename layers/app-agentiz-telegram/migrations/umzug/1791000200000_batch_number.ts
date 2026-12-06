import { DataTypes } from 'sequelize';

/**
 * `number` on a batch: the task's per-project number («№12»).
 *
 * `addColumn` and `addIndex` only (a real ALTER on sqlite). The unique index is composite and treats
 * NULLs as distinct on both dialects, so batches that never became a task do not collide. Batches
 * that already became tasks are numbered in the order they were made.
 */
type QI = {
  sequelize: { query: (sql: string, options?: Record<string, unknown>) => Promise<unknown> };
  addColumn: (table: string, column: string, attr: Record<string, unknown>) => Promise<unknown>;
  addIndex: (table: string, fields: string[], options?: Record<string, unknown>) => Promise<unknown>;
  removeIndex: (table: string, name: string) => Promise<unknown>;
  removeColumn: (table: string, column: string) => Promise<unknown>;
};

const TABLE = 'agentiz_telegram_batches';
const INDEX = 'agentiz_telegram_batches_project_number';

export async function up({ context }: { context: QI }) {
  await context.addColumn(TABLE, 'number', { type: DataTypes.INTEGER, allowNull: true });

  const rows = await context.sequelize.query(
    `SELECT "id", "projectId" FROM ${TABLE} WHERE "taskId" IS NOT NULL ORDER BY "createdAt" ASC, "id" ASC`,
    { type: 'SELECT' },
  ) as Array<{ id: string; projectId: string }>;
  const next = new Map<string, number>();
  for (const row of rows) {
    const number = (next.get(row.projectId) ?? 0) + 1;
    next.set(row.projectId, number);
    await context.sequelize.query(`UPDATE ${TABLE} SET "number" = :number WHERE "id" = :id`, { replacements: { number, id: row.id } });
  }

  await context.addIndex(TABLE, ['projectId', 'number'], { name: INDEX, unique: true });
}

export async function down({ context }: { context: QI }) {
  await context.removeIndex(TABLE, INDEX);
  await context.removeColumn(TABLE, 'number');
}
