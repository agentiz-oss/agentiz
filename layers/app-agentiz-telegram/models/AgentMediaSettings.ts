import { Table, Column, Model, DataType } from 'sequelize-typescript';
import { InferAttributes, InferCreationAttributes, CreationOptional } from 'sequelize';

/**
 * Speech-to-text for the «Разбор видео» node. One row, id `default`.
 *
 * Same reasoning as the bot token: a table of our own rather than app-manager `settings`, because
 * those log every stored value. `AGENTIZ_TRANSCRIBE_API_KEY` / `OPENAI_API_KEY` in the environment
 * win over the stored key. The API is OpenAI's `/audio/transcriptions` shape, so any service that
 * speaks it works through `baseUrl`.
 */
@Table({ tableName: 'agentiz_media_settings', timestamps: true })
export class AgentMediaSettings extends Model<
  InferAttributes<AgentMediaSettings>,
  InferCreationAttributes<AgentMediaSettings>
> {
  @Column({ type: DataType.STRING, primaryKey: true })
  declare id: string;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare apiKey: string | null;

  @Column({ type: DataType.STRING, allowNull: true })
  declare model: string | null;

  @Column({ type: DataType.STRING, allowNull: true })
  declare baseUrl: string | null;

  /** ISO-639-1 hint, e.g. `ru`. Empty = let the model detect. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare language: string | null;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare lastError: string | null;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare createdAt: CreationOptional<Date>;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare updatedAt: CreationOptional<Date>;
}
