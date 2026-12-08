import { DataTypes, QueryTypes } from 'sequelize';
import { jobWorkspaceKey } from '../../lib/workspaceRoots';

/**
 * The server becomes the only owner of "who is in this directory" (`lib/workspaceRoots.ts`).
 *
 * - `agentiz_workers.workspaceRoots` — where agent directories on that machine are meant to live.
 * - `agentiz_run_jobs.workspaceKey` — the directory a job works in, filtered on by the claim; the
 *   live jobs are backfilled from their snapshots so a job queued before the deploy is still kept
 *   apart from its neighbour. Finished jobs keep NULL: the claim only ever compares against
 *   `leased`/`running` rows.
 * - `agentiz_run_jobs.transientRetries` — automatic retries of a delivery that failed for a reason
 *   that goes away by itself.
 *
 * - `agentiz_task_workspaces` — a worker directory owned by one task (`source.workspace.perTask`),
 *   removed after the pull request it produced is merged.
 *
 * Only `addColumn`, `addIndex` and `createTable`: safe on sqlite (see the note on `changeColumn`
 * in AGENTS.md).
 */
type QI = {
  sequelize: {
    getDialect: () => string;
    query: (sql: string, options?: Record<string, unknown>) => Promise<any>;
  };
  describeTable: (table: string) => Promise<Record<string, unknown>>;
  addColumn: (table: string, column: string, attr: Record<string, unknown>) => Promise<unknown>;
  removeColumn: (table: string, column: string) => Promise<unknown>;
  addIndex: (table: string, fields: string[], options?: Record<string, unknown>) => Promise<unknown>;
  removeIndex: (table: string, name: string) => Promise<unknown>;
  createTable: (name: string, attrs: Record<string, unknown>) => Promise<unknown>;
  dropTable: (name: string) => Promise<unknown>;
  showAllTables: () => Promise<Array<string | { tableName: string }>>;
};

const TASK_WORKSPACES = 'agentiz_task_workspaces';

const WORKERS = 'agentiz_workers';
const JOBS = 'agentiz_run_jobs';
const INDEX = 'agentiz_run_jobs_workspace_key_status';

export async function up({ context }: { context: QI }) {
  const json = context.sequelize.getDialect() === 'postgres' ? DataTypes.JSONB : DataTypes.JSON;
  const workers = await context.describeTable(WORKERS);
  if (!workers.workspaceRoots) {
    await context.addColumn(WORKERS, 'workspaceRoots', { type: json, allowNull: true });
  }
  const jobs = await context.describeTable(JOBS);
  if (!jobs.workspaceKey) {
    await context.addColumn(JOBS, 'workspaceKey', { type: DataTypes.STRING, allowNull: true });
    await context.addIndex(JOBS, ['workspaceKey', 'status'], { name: INDEX });
  }
  if (!jobs.transientRetries) {
    await context.addColumn(JOBS, 'transientRetries', { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 });
  }

  const tables = (await context.showAllTables()).map((item) => (typeof item === 'string' ? item : item.tableName));
  if (!tables.includes(TASK_WORKSPACES)) {
    await context.createTable(TASK_WORKSPACES, {
      id: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
      projectId: { type: DataTypes.STRING, allowNull: false },
      taskId: { type: DataTypes.STRING, allowNull: false },
      workerId: { type: DataTypes.STRING, allowNull: false },
      path: { type: DataTypes.STRING, allowNull: false },
      basePath: { type: DataTypes.STRING, allowNull: false },
      lastRunId: { type: DataTypes.STRING, allowNull: false },
      status: { type: DataTypes.STRING, allowNull: false, defaultValue: 'active' },
      repositoryId: { type: DataTypes.STRING, allowNull: true },
      pullRequestNumber: { type: DataTypes.STRING, allowNull: true },
      pullRequestUrl: { type: DataTypes.STRING, allowNull: true },
      branch: { type: DataTypes.STRING, allowNull: true },
      pushedCommitSha: { type: DataTypes.STRING, allowNull: true },
      checkedAt: { type: DataTypes.DATE, allowNull: true },
      mergedAt: { type: DataTypes.DATE, allowNull: true },
      removedAt: { type: DataTypes.DATE, allowNull: true },
      lastError: { type: DataTypes.TEXT, allowNull: true },
      createdAt: { type: DataTypes.DATE, allowNull: false },
      updatedAt: { type: DataTypes.DATE, allowNull: false },
    });
    await context.addIndex(TASK_WORKSPACES, ['workerId', 'path'], { name: 'agentiz_task_workspaces_worker_path', unique: true });
    await context.addIndex(TASK_WORKSPACES, ['taskId'], { name: 'agentiz_task_workspaces_task' });
    await context.addIndex(TASK_WORKSPACES, ['status'], { name: 'agentiz_task_workspaces_status' });
  }

  const live = await context.sequelize.query(
    `SELECT "id", "snapshot", "requiredWorkerId" FROM "${JOBS}" WHERE "status" IN ('queued', 'leased', 'running', 'released')`,
    { type: QueryTypes.SELECT },
  ) as Array<{ id: string; snapshot: unknown; requiredWorkerId: string | null }>;
  for (const row of live) {
    const snapshot = typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : row.snapshot;
    const key = jobWorkspaceKey({ snapshot, requiredWorkerId: row.requiredWorkerId });
    if (!key) continue;
    await context.sequelize.query(`UPDATE "${JOBS}" SET "workspaceKey" = :key WHERE "id" = :id`,
      { replacements: { key, id: row.id } });
  }
}

export async function down({ context }: { context: QI }) {
  const tables = (await context.showAllTables()).map((item) => (typeof item === 'string' ? item : item.tableName));
  if (tables.includes(TASK_WORKSPACES)) await context.dropTable(TASK_WORKSPACES);
  const jobs = await context.describeTable(JOBS);
  if (jobs.workspaceKey) {
    await context.removeIndex(JOBS, INDEX);
    await context.removeColumn(JOBS, 'workspaceKey');
  }
  if (jobs.transientRetries) await context.removeColumn(JOBS, 'transientRetries');
  const workers = await context.describeTable(WORKERS);
  if (workers.workspaceRoots) await context.removeColumn(WORKERS, 'workspaceRoots');
}
