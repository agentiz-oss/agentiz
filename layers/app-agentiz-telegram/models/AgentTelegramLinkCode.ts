import { Table, Column, Model, DataType } from 'sequelize-typescript';
import { InferAttributes, InferCreationAttributes, CreationOptional } from 'sequelize';

/**
 * A one-time code that links whichever chat sends it to `projectId`.
 *
 * The code *is* the authorisation: whoever can issue one (MCP, panel) decides the project, and
 * whoever can post into the chat decides the chat. Single use, short-lived.
 */
@Table({ tableName: 'agentiz_telegram_link_codes', timestamps: true })
export class AgentTelegramLinkCode extends Model<
  InferAttributes<AgentTelegramLinkCode>,
  InferCreationAttributes<AgentTelegramLinkCode>
> {
  @Column({ type: DataType.STRING, primaryKey: true })
  declare code: string;

  @Column({ type: DataType.STRING, allowNull: false })
  declare projectId: string;

  @Column({ type: DataType.STRING, allowNull: true })
  declare createdBy: string | null;

  @Column({ type: DataType.DATE, allowNull: false })
  declare expiresAt: Date;

  @Column({ type: DataType.DATE, allowNull: true })
  declare usedAt: Date | null;

  @Column({ type: DataType.STRING, allowNull: true })
  declare usedByChatId: string | null;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare createdAt: CreationOptional<Date>;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare updatedAt: CreationOptional<Date>;
}
