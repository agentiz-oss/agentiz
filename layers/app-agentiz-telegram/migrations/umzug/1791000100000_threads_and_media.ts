import { DataTypes } from 'sequelize';

/** Bot messages tied to tasks (for replies), and speech-to-text settings. createTable/addIndex only. */
type QI = {
  createTable: (name: string, attrs: Record<string, unknown>) => Promise<unknown>;
  addIndex: (table: string, fields: string[], options?: Record<string, unknown>) => Promise<unknown>;
  dropTable: (name: string) => Promise<unknown>;
};

export async function up({ context }: { context: QI }) {
  await context.createTable('agentiz_telegram_threads', {
    id: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
    chatId: { type: DataTypes.STRING, allowNull: false },
    messageId: { type: DataTypes.INTEGER, allowNull: false },
    taskId: { type: DataTypes.STRING, allowNull: false },
    kind: { type: DataTypes.STRING, allowNull: false },
    text: { type: DataTypes.TEXT, allowNull: true },
    answeredAt: { type: DataTypes.DATE, allowNull: true },
    createdAt: { type: DataTypes.DATE, allowNull: true },
    updatedAt: { type: DataTypes.DATE, allowNull: true },
  });
  await context.addIndex('agentiz_telegram_threads', ['chatId', 'messageId'], { name: 'agentiz_telegram_threads_message', unique: true });
  await context.addIndex('agentiz_telegram_threads', ['taskId'], { name: 'agentiz_telegram_threads_task' });

  await context.createTable('agentiz_media_settings', {
    id: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
    apiKey: { type: DataTypes.TEXT, allowNull: true },
    model: { type: DataTypes.STRING, allowNull: true },
    baseUrl: { type: DataTypes.STRING, allowNull: true },
    language: { type: DataTypes.STRING, allowNull: true },
    lastError: { type: DataTypes.TEXT, allowNull: true },
    createdAt: { type: DataTypes.DATE, allowNull: true },
    updatedAt: { type: DataTypes.DATE, allowNull: true },
  });
}

export async function down({ context }: { context: QI }) {
  await context.dropTable('agentiz_media_settings');
  await context.dropTable('agentiz_telegram_threads');
}
