import { Table, Column, Model, DataType, Default } from 'sequelize-typescript';
import { InferAttributes, InferCreationAttributes, CreationOptional } from 'sequelize';
import { randomUUID } from 'crypto';

/**
 * A message the bot sent about a task — «Задача создана: …» or a clarifying question.
 *
 * A Telegram reply to one of these is a reply **to that task**: it lands in the task's thread as a
 * comment instead of opening a new batch. Keyed by (chatId, messageId), which is exactly what
 * `reply_to_message` carries.
 */
@Table({ tableName: 'agentiz_telegram_threads', timestamps: true })
export class AgentTelegramThread extends Model<
  InferAttributes<AgentTelegramThread>,
  InferCreationAttributes<AgentTelegramThread>
> {
  @Default(() => randomUUID())
  @Column({ type: DataType.STRING, primaryKey: true })
  declare id: CreationOptional<string>;

  @Column({ type: DataType.STRING, allowNull: false })
  declare chatId: string;

  @Column({ type: DataType.INTEGER, allowNull: false })
  declare messageId: number;

  @Column({ type: DataType.STRING, allowNull: false })
  declare taskId: string;

  /**
   * `created` (the «задача создана» note), `question` (the bot asked something), `duplicate` (`text` = batch id),
   * `published` (a message about several finished tasks: `text` = their ids, comma-separated, `taskId` = the last).
   */
  @Column({ type: DataType.STRING, allowNull: false })
  declare kind: string;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare text: string | null;

  @Column({ type: DataType.DATE, allowNull: true })
  declare answeredAt: Date | null;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare createdAt: CreationOptional<Date>;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare updatedAt: CreationOptional<Date>;
}
