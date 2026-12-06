import { DataTypes } from 'sequelize';

/**
 * Four tables of the Telegram layer. `createTable` + `addIndex` only — nothing here rebuilds a
 * table, so the sqlite hazard described in AGENTS.md cannot apply.
 */
type QI = {
  sequelize: { getDialect: () => string };
  createTable: (name: string, attrs: Record<string, unknown>) => Promise<unknown>;
  addIndex: (table: string, fields: string[], options?: Record<string, unknown>) => Promise<unknown>;
  dropTable: (name: string) => Promise<unknown>;
};

const BOTS = 'agentiz_telegram_bots';
const CHATS = 'agentiz_telegram_chats';
const CODES = 'agentiz_telegram_link_codes';
const BATCHES = 'agentiz_telegram_batches';

const timestamps = {
  createdAt: { type: DataTypes.DATE, allowNull: true },
  updatedAt: { type: DataTypes.DATE, allowNull: true },
};

export async function up({ context }: { context: QI }) {
  const json = context.sequelize.getDialect() === 'postgres' ? DataTypes.JSONB : DataTypes.JSON;

  await context.createTable(BOTS, {
    id: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
    token: { type: DataTypes.TEXT, allowNull: true },
    webhookSecret: { type: DataTypes.STRING, allowNull: true },
    username: { type: DataTypes.STRING, allowNull: true },
    botUserId: { type: DataTypes.STRING, allowNull: true },
    webhookUrl: { type: DataTypes.STRING, allowNull: true },
    webhookSetAt: { type: DataTypes.DATE, allowNull: true },
    lastUpdateAt: { type: DataTypes.DATE, allowNull: true },
    updateCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    lastError: { type: DataTypes.TEXT, allowNull: true },
    ...timestamps,
  });

  await context.createTable(CHATS, {
    id: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
    chatId: { type: DataTypes.STRING, allowNull: false },
    projectId: { type: DataTypes.STRING, allowNull: false },
    title: { type: DataTypes.STRING, allowNull: true },
    chatType: { type: DataTypes.STRING, allowNull: true },
    linkedBy: { type: DataTypes.STRING, allowNull: true },
    isActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    lastMessageAt: { type: DataTypes.DATE, allowNull: true },
    ...timestamps,
  });
  await context.addIndex(CHATS, ['chatId'], { name: 'agentiz_telegram_chats_chat', unique: true });
  await context.addIndex(CHATS, ['projectId'], { name: 'agentiz_telegram_chats_project' });

  await context.createTable(CODES, {
    code: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
    projectId: { type: DataTypes.STRING, allowNull: false },
    createdBy: { type: DataTypes.STRING, allowNull: true },
    expiresAt: { type: DataTypes.DATE, allowNull: false },
    usedAt: { type: DataTypes.DATE, allowNull: true },
    usedByChatId: { type: DataTypes.STRING, allowNull: true },
    ...timestamps,
  });

  await context.createTable(BATCHES, {
    id: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
    chatId: { type: DataTypes.STRING, allowNull: false },
    projectId: { type: DataTypes.STRING, allowNull: false },
    status: { type: DataTypes.STRING, allowNull: false },
    openedAt: { type: DataTypes.DATE, allowNull: false },
    closesAt: { type: DataTypes.DATE, allowNull: false },
    closedAt: { type: DataTypes.DATE, allowNull: true },
    messages: { type: json, allowNull: false },
    files: { type: json, allowNull: true },
    taskId: { type: DataTypes.STRING, allowNull: true },
    error: { type: DataTypes.TEXT, allowNull: true },
    ...timestamps,
  });
  await context.addIndex(BATCHES, ['status', 'closesAt'], { name: 'agentiz_telegram_batches_due' });
  await context.addIndex(BATCHES, ['chatId', 'status'], { name: 'agentiz_telegram_batches_chat' });
  await context.addIndex(BATCHES, ['projectId', 'createdAt'], { name: 'agentiz_telegram_batches_project' });
}

export async function down({ context }: { context: QI }) {
  await context.dropTable(BATCHES);
  await context.dropTable(CODES);
  await context.dropTable(CHATS);
  await context.dropTable(BOTS);
}
