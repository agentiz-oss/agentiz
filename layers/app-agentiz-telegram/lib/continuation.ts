import { AgentTask } from '../../app-agentiz/models/AgentTask';
import { AgentTaskComment } from '../../app-agentiz/models/AgentTaskComment';
import { AgentTelegramBatch } from '../models/AgentTelegramBatch';
import { referencedNumbers } from './existingTask';

/** `workflowStatus` the publishing flow writes when the task's change went to main. */
export const PUBLISHED_STATUS = 'опубликовано';

/** The status is free text of the customer's flow: «опубликовано», «опубликовано в main», «published»… */
const PUBLISHED_WORDS = /^(?:опубликован|выложен|выпущен|published|released)/iu;

export function isPublished(task: Pick<AgentTask, 'workflowStatus'>): boolean {
  return PUBLISHED_WORDS.test(String(task.workflowStatus ?? '').trim());
}

/**
 * Which of the tasks a «published» message listed the reply is about: the one the person named
 * («№12», «#12»), else the last of the list.
 */
export async function pickPublishedTask(ids: string[], text: string): Promise<AgentTask | null> {
  if (ids.length === 0) return null;
  const wanted = referencedNumbers(text);
  if (wanted.length > 0) {
    const batches = await AgentTelegramBatch.findAll({ where: { taskId: ids } });
    const hit = batches.find((batch) => batch.number !== null && wanted.includes(batch.number));
    if (hit?.taskId) return AgentTask.findByPk(hit.taskId);
    // A number outside the list is still the person's word: look it up in the project, never swap it for the last one.
    const first = await AgentTask.findByPk(ids[0]);
    if (first) {
      const named = await AgentTelegramBatch.findOne({ where: { projectId: first.projectId, number: wanted } });
      if (named?.taskId) return AgentTask.findByPk(named.taskId);
    }
  }
  return AgentTask.findByPk(ids[ids.length - 1]);
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/**
 * What a new task needs to continue an old, already published one: its text and the last things
 * the agents said about it. The agent starts from this instead of from nothing.
 */
export async function continuationBlock(taskId: string): Promise<string> {
  const task = await AgentTask.findByPk(taskId);
  if (!task) return '';
  const batch = await AgentTelegramBatch.findOne({ where: { taskId } });
  const comments = await AgentTaskComment.findAll({ where: { taskId }, order: [['createdAt', 'DESC']], limit: 20 });
  const fromAgents = comments.filter((comment) => comment.authorKind !== 'human' && !(comment.meta as any)?.silent);
  // What a run wrote beats the flow's own status notes.
  const agent = [...fromAgents.filter((comment) => comment.runId), ...fromAgents.filter((comment) => !comment.runId)].slice(0, 2).reverse();
  const name = batch?.number ? `№${batch.number}` : `«${task.title}»`;
  return [
    `Это продолжение задачи ${name}: её правки уже опубликованы. Пользователь возвращается к ней с новой просьбой.`,
    'Сначала посмотри, что было сделано (код в telegram/next и main, коммиты по этой задаче), и скажи, как новая просьба ложится на сделанное: уточни или сразу добавь исправления.',
    `### Предыдущая задача: ${task.title}`,
    clip(String(task.description ?? ''), 1500),
    ...agent.map((comment) => `### Что писал агент\n${clip(comment.body, 1200)}`),
  ].filter(Boolean).join('\n\n');
}
