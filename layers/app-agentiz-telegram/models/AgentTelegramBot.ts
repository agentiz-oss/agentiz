import { Table, Column, Model, DataType, Default } from 'sequelize-typescript';
import { InferAttributes, InferCreationAttributes, CreationOptional } from 'sequelize';

/**
 * The installation's one bot. A single row, id `default`.
 *
 * The token lives here and not in app-manager's `settings` table on purpose: app-manager logs
 * `Setting saved in database: <key>: <value>` for every stored setting, and a bot token in the log
 * is a bot anybody with log access can drive. `AGENTIZ_TELEGRAM_BOT_TOKEN` in the environment still
 * wins over this row — same precedence as every other setting here.
 *
 * `webhookSecret` is ours, issued *to* Telegram through `setWebhook(secret_token)`; Telegram echoes
 * it in `X-Telegram-Bot-Api-Secret-Token` on every delivery, which is the whole authentication of
 * the receiving endpoint.
 */
@Table({ tableName: 'agentiz_telegram_bots', timestamps: true })
export class AgentTelegramBot extends Model<
  InferAttributes<AgentTelegramBot>,
  InferCreationAttributes<AgentTelegramBot>
> {
  @Column({ type: DataType.STRING, primaryKey: true })
  declare id: string;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare token: string | null;

  @Column({ type: DataType.STRING, allowNull: true })
  declare webhookSecret: string | null;

  /** From `getMe`: what people type after `@`, and what a deep link is built from. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare username: string | null;

  @Column({ type: DataType.STRING, allowNull: true })
  declare botUserId: string | null;

  /** The URL we last told Telegram to deliver to. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare webhookUrl: string | null;

  @Column({ type: DataType.DATE, allowNull: true })
  declare webhookSetAt: Date | null;

  @Column({ type: DataType.DATE, allowNull: true })
  declare lastUpdateAt: Date | null;

  @Default(0)
  @Column({ type: DataType.INTEGER, allowNull: false, defaultValue: 0 })
  declare updateCount: CreationOptional<number>;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare lastError: string | null;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare createdAt: CreationOptional<Date>;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare updatedAt: CreationOptional<Date>;
}
