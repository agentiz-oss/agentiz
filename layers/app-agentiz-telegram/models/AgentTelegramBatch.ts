import { Table, Column, Model, DataType, Default } from 'sequelize-typescript';
import { InferAttributes, InferCreationAttributes, CreationOptional } from 'sequelize';
import { randomUUID } from 'crypto';

export type TelegramBatchStatus = 'open' | 'closed' | 'failed';

/** One message as the batch keeps it — enough to rebuild the text and to fetch its file. */
export interface TelegramBatchMessage {
  messageId: number;
  date: string;
  from: string;
  /** Telegram id of the sender (`message.from.id`) — what a mention without a username needs. Absent in batches from before it was kept. */
  fromUserId?: number;
  /** `@username` of the sender, without the `@`, when they have one. */
  fromUsername?: string;
  text: string;
  /** Addresses hidden behind words (`text_link`): not in `text`, but part of what was sent. */
  links?: string[];
  /** A reply to a task that is already published: this message is a new task that continues it. */
  continuesTaskId?: string;
  media: TelegramMediaRef | null;
}

export interface TelegramMediaRef {
  kind: 'photo' | 'video' | 'video_note' | 'animation' | 'document' | 'audio' | 'voice' | 'sticker';
  fileId: string;
  fileUniqueId: string;
  fileName: string | null;
  mimeType: string | null;
  size: number | null;
}

/** A file after the batch closed: either on disk under the batch's directory, or why it is not. */
export interface TelegramBatchFile {
  messageId: number;
  kind: TelegramMediaRef['kind'];
  fileName: string;
  mimeType: string | null;
  size: number | null;
  /** Relative to the telegram files root. Absent when the download failed, was refused or the task already took the file. */
  storagePath?: string;
  /** The staged copy was deleted after the task adopted it. */
  removed?: boolean;
  error?: string;
  /** Of the downloaded bytes — how the same video sent again is recognised. */
  sha256?: string;
}

/**
 * Messages of one chat gathered over a fixed window: the first message opens it, `closesAt` is
 * first + 5 minutes, and everything in between lands here. A closed batch is what the workflow
 * event is raised from.
 *
 * Kept in the database rather than in memory so a deploy in the middle of a window loses nothing:
 * the sweeper closes whatever is overdue when the server comes back.
 */
@Table({ tableName: 'agentiz_telegram_batches', timestamps: true })
export class AgentTelegramBatch extends Model<
  InferAttributes<AgentTelegramBatch>,
  InferCreationAttributes<AgentTelegramBatch>
> {
  @Default(() => randomUUID())
  @Column({ type: DataType.STRING, primaryKey: true })
  declare id: CreationOptional<string>;

  @Column({ type: DataType.STRING, allowNull: false })
  declare chatId: string;

  @Column({ type: DataType.STRING, allowNull: false })
  declare projectId: string;

  @Column({ type: DataType.STRING, allowNull: false })
  declare status: TelegramBatchStatus;

  @Column({ type: DataType.DATE, allowNull: false })
  declare openedAt: Date;

  @Column({ type: DataType.DATE, allowNull: false })
  declare closesAt: Date;

  @Column({ type: DataType.DATE, allowNull: true })
  declare closedAt: Date | null;

  @Column({ type: DataType.JSONB, allowNull: false })
  declare messages: TelegramBatchMessage[];

  @Column({ type: DataType.JSONB, allowNull: true })
  declare files: TelegramBatchFile[] | null;

  /**
   * The task's number in its project, counted over the tasks made of Telegram batches: «№12».
   * What the bot says in the chat and what the task's title starts with, so a person and an agent
   * name the same thing. Unique per project (index `agentiz_telegram_batches_project_number`).
   */
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare number: number | null;

  /** The task a workflow made of this batch, once one did. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare taskId: string | null;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare error: string | null;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare createdAt: CreationOptional<Date>;

  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare updatedAt: CreationOptional<Date>;
}
