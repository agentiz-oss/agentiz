import { Table, Column, Model, DataType, Default } from 'sequelize-typescript';
import { InferAttributes, InferCreationAttributes, CreationOptional } from 'sequelize';
import { randomUUID } from 'crypto';

/**
 * A Telegram chat linked to a project. One chat belongs to one project (unique `chatId`); a project
 * may listen to several chats.
 *
 * `chatId` is a string: Telegram ids of supergroups and channels are `-100…` and exceed 2^31, and
 * there is nothing to compute with them.
 */
@Table({ tableName: 'agentiz_telegram_chats', timestamps: true })
export class AgentTelegramChat extends Model<
  InferAttributes<AgentTelegramChat>,
  InferCreationAttributes<AgentTelegramChat>
> {
  @Default(() => randomUUID())
  @Column({ type: DataType.STRING, primaryKey: true })
  declare id: CreationOptional<string>;

  @Column({ type: DataType.STRING, allowNull: false, unique: true })
  declare chatId: string;

  @Column({ type: DataType.STRING, allowNull: false })
  declare projectId: string;

  @Column({ type: DataType.STRING, allowNull: true })
  declare title: string | null;

  /** `group`, `supergroup`, `channel`, `private`. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare chatType: string | null;

  /** Who sent the link code — a Telegram name, for the record. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare linkedBy: string | null;

  @Default(true)
  @Column({ type: DataType.BOOLEAN, allowNull: false, defaultValue: true })
  declare isActive: CreationOptional<boolean>;

  @Column({ type: DataType.DATE, allowNull: true })
  declare lastMessageAt: Date | null;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare createdAt: CreationOptional<Date>;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare updatedAt: CreationOptional<Date>;
}
