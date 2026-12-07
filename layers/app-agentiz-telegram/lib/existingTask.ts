import { Op } from 'sequelize';
import { AgentTask } from '../../app-agentiz/models/AgentTask';
import { AgentTaskComment } from '../../app-agentiz/models/AgentTaskComment';
import { AgentTelegramBatch } from '../models/AgentTelegramBatch';

/**
 * Is this batch about a task that already exists? Three ways to know, in this order: the person
 * named it («#5», «к задаче 5»), sent a file we already have (Telegram's `file_unique_id` survives
 * a forward, the sha256 of the bytes survives a re-upload), or sent a link seen before.
 */

/** What a reply keeps about itself in `AgentTaskComment.meta`, so it is remembered like a batch. */
export interface RememberedFile {
  fileUniqueId?: string | null;
  sha256?: string | null;
}

export interface ExistingTask {
  task: AgentTask;
  number: number | null;
  why: 'reference' | 'file' | 'link';
  /** `file_unique_id`s and hashes of this batch's files the task already has. */
  known: Set<string>;
}

const REFERENCE = /(?:^|[\s(,.:;])(?:#|№\s?|(?:к|по|в)\s+задач[еи]\s*(?:#|№)?\s*)(\d{1,5})(?![\p{L}\p{N}_])/giu;
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>()«»"']+|\bt\.me\/[^\s<>()«»"']+/gi;

export function referencedNumbers(text: string): number[] {
  return [...text.matchAll(REFERENCE)].map((match) => Number(match[1]));
}

/**
 * Links as compared: no scheme, `www.`, trailing punctuation or tracking parameters. A bare domain
 * is not remembered — the product's own site in a message says nothing about which request it is.
 */
export function linksOf(text: string): string[] {
  const found: string[] = [];
  for (const raw of text.match(URL_IN_TEXT) ?? []) {
    try {
      const url = new URL(/^https?:/i.test(raw) ? raw.replace(/[.,;:!?]+$/, '') : `https://${raw.replace(/[.,;:!?]+$/, '')}`);
      for (const key of [...url.searchParams.keys()]) if (/^(utm_|si$|igsh$|fbclid$)/i.test(key)) url.searchParams.delete(key);
      const rest = `${url.pathname.replace(/\/+$/, '')}${url.search}${url.hash}`;
      if (rest) found.push(`${url.hostname.toLowerCase().replace(/^www\./, '')}${rest}`);
    } catch { /* not a link after all */ }
  }
  return [...new Set(found)];
}

/** What is left of the messages once references and links are taken out — is anything new being said? */
export function saysMore(text: string): boolean {
  return /\p{L}{2,}/u.test(text.replace(URL_IN_TEXT, ' ').replace(REFERENCE, ' ').replace(/(?:к|по|в)\s+задач[еи]/giu, ' '));
}

export async function findExistingTask(batch: AgentTelegramBatch): Promise<ExistingTask | null> {
  const earlier = await AgentTelegramBatch.findAll({
    where: { projectId: batch.projectId, taskId: { [Op.ne]: null }, id: { [Op.ne]: batch.id } },
    order: [['openedAt', 'DESC']],
  });
  if (earlier.length === 0) return null;
  const comments = (await AgentTaskComment.findAll({
    where: { taskId: [...new Set(earlier.map((item) => item.taskId!))] },
    order: [['createdAt', 'DESC']],
  })).filter((comment) => (comment.meta as Record<string, unknown> | null)?.kind === 'telegram.reply');

  const filesOfTask = new Map<string, Set<string>>();
  const linksOfTask = new Map<string, Set<string>>();
  const remember = (map: Map<string, Set<string>>, taskId: string, values: Array<string | null | undefined>) => {
    const set = map.get(taskId) ?? new Set<string>();
    values.forEach((value) => value && set.add(value));
    map.set(taskId, set);
  };
  for (const item of earlier) {
    for (const message of item.messages ?? []) {
      remember(filesOfTask, item.taskId!, [message.media?.fileUniqueId]);
      remember(linksOfTask, item.taskId!, linksOf([message.text, ...(message.links ?? [])].join('\n')));
    }
    remember(filesOfTask, item.taskId!, (item.files ?? []).map((file) => file.sha256));
  }
  for (const comment of comments) {
    const meta = comment.meta as { files?: RememberedFile[]; links?: string[] };
    remember(filesOfTask, comment.taskId, (meta.files ?? []).flatMap((file) => [file.fileUniqueId, file.sha256]));
    remember(linksOfTask, comment.taskId, meta.links ?? []);
  }

  const mine = [
    ...(batch.messages ?? []).map((message) => message.media?.fileUniqueId),
    ...(batch.files ?? []).map((file) => file.sha256),
  ].filter((value): value is string => Boolean(value));
  const text = (batch.messages ?? []).map((message) => message.text).join('\n');
  const links = linksOf((batch.messages ?? []).flatMap((message) => [message.text, ...(message.links ?? [])]).join('\n'));

  const found = async (taskId: string, why: ExistingTask['why']): Promise<ExistingTask | null> => {
    const task = await AgentTask.findByPk(taskId);
    if (!task) return null;
    // Only a task named outright may be a closed one. The same file or link sent after the task was
    // closed means «it is still not done» — that is a new task, not a note on a dead one.
    if (why !== 'reference' && isClosedForWork(task)) return null;
    const number = earlier.find((item) => item.taskId === taskId && item.number)?.number ?? null;
    return { task, number, why, known: new Set(mine.filter((value) => filesOfTask.get(taskId)?.has(value))) };
  };

  for (const number of referencedNumbers(text)) {
    const named = earlier.find((item) => item.number === number);
    const result = named ? await found(named.taskId!, 'reference') : null;
    if (result) return result;
  }
  for (const [values, map, why] of [[mine, filesOfTask, 'file'], [links, linksOfTask, 'link']] as const) {
    // `earlier` is newest first, so the latest task that has it wins.
    for (const item of earlier) {
      if (!values.some((value) => map.get(item.taskId!)?.has(value))) continue;
      const result = await found(item.taskId!, why);
      if (result) return result;
    }
  }
  return null;
}

/** A task nobody is going to work on: what is added to it must not wake a flow. */
export function isClosedForWork(task: Pick<AgentTask, 'status'>): boolean {
  return task.status === 'cancelled' || task.status === 'ignored';
}
