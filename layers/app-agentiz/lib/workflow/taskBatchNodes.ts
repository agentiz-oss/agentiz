import fs from 'fs';
import type { NodeContext, NodeResult, NodeTypeDefinition, WorkflowMsg } from '@nodeknit/app-workflow';
import { AgentTask } from '../../models/AgentTask';
import { AgentTaskComment } from '../../models/AgentTaskComment';
import { AgentTaskService } from '../../services/AgentTaskService';
import {
  attachmentDiskPath,
  listTaskAttachments,
  MAX_ATTACHMENTS_PER_TASK,
  storeAttachment,
} from '../taskAttachments';
import { cloneWorkerFile, isWorkerFile } from '../workerFiles';
import type { AgentTaskStatus } from '../../types/agentiz';
import { tasksBatchDocs, tasksFinishDocs, tasksQuietDocs } from './nodeDocs';

/**
 * «Копим мелкие задачи, потом делаем их одним заходом» — two nodes around one umbrella task.
 *
 * `agentiz.tasks.batch` looks at a project's fresh tasks and, once there are enough of them or the
 * oldest has waited long enough, folds them into **one** new task: the descriptions one after another,
 * the attachments copied over. A run is tied to exactly one task, and that is not changed here — the
 * umbrella is what lets an ordinary `agentiz.pipeline` node do the whole pile in one session.
 * `agentiz.tasks.finish` then closes (or hands back) every task that went in.
 *
 * Which task is "in a batch" is the `workflowStatus` text, the same marker `agentiz.task.next`
 * recognises its own tasks by — so a person reading the board sees «в пачке» on each of them, and a
 * second pass of the schedule cannot take them twice.
 */

const DEFAULT_MIN_COUNT = 3;
const DEFAULT_MAX_AGE_HOURS = 24;
const DEFAULT_LIMIT = 20;
const DEFAULT_TAKEN_TEXT = 'в пачке';
const DEFAULT_BATCH_TAGS = 'batch';
const DEFAULT_CLOSED_TEXT = 'закрыта';
/** Read at most this many fresh tasks to pick from — a guard, not a product decision. */
const CANDIDATE_SCAN = 500;
/** Statuses a run owns; a task in one of them is never closed from under it. */
const RUN_OWNED = new Set<AgentTaskStatus>(['queued', 'running', 'waiting_input']);

function stringList(value: unknown): string[] {
  const items = Array.isArray(value)
    ? value.map((item) => String(item))
    : String(value ?? '').split(/[,\n]/);
  return items.map((item) => item.trim()).filter(Boolean);
}

function renderTemplate(template: unknown, msg: WorkflowMsg): string {
  return String(template ?? '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, path: string) => {
    let current: unknown = msg;
    for (const key of path.split('.')) {
      if (current === null || current === undefined || typeof current !== 'object') return '';
      current = (current as Record<string, unknown>)[key];
    }
    if (current === null || current === undefined) return '';
    return typeof current === 'object' ? JSON.stringify(current) : String(current);
  });
}

function positiveNumber(value: unknown, fallback: number): number {
  const parsed = Number(value ?? NaN);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function tagsOf(task: Pick<AgentTask, 'tags'>): string[] {
  return Array.isArray(task.tags) ? task.tags.map((tag) => String(tag).toLowerCase()) : [];
}

/** The fresh tasks of a project a batch may take, oldest first. Exported for tests. */
export async function batchCandidates(input: {
  projectId: string;
  tags: string[];
  excludeTags: string[];
  limit: number;
  /** Take only tasks with this text status (set by a triage step), whatever their status. */
  readyText?: string | null;
}): Promise<AgentTask[]> {
  // With a triage step in front, the task has already been through a run of its own (status
  // `done`), so "fresh" is told by the text status the triage wrote, not by `new`.
  const where = input.readyText
    ? { projectId: input.projectId, workflowStatus: input.readyText }
    : { projectId: input.projectId, status: 'new', workflowStatus: null as string | null };
  const rows = await AgentTask.findAll({
    where,
    order: [['createdAt', 'ASC'], ['id', 'ASC']],
    limit: CANDIDATE_SCAN,
  });
  const wanted = input.tags.map((tag) => tag.toLowerCase());
  const excluded = new Set(input.excludeTags.map((tag) => tag.toLowerCase()));
  return rows
    .filter((task) => {
      if (input.readyText && (RUN_OWNED.has(task.status) || task.status === 'cancelled' || task.status === 'ignored')) return false;
      const tags = tagsOf(task);
      if (tags.some((tag) => excluded.has(tag))) return false;
      return wanted.length === 0 || tags.some((tag) => wanted.includes(tag));
    })
    .slice(0, input.limit);
}

/**
 * When a person last said something about a task: its creation, or the newest human comment.
 * Agent and system comments do not count — a triage answer must not restart the wait.
 */
async function lastHumanWordAt(task: AgentTask): Promise<number> {
  const comment = await AgentTaskComment.findOne({
    where: { taskId: task.id, authorKind: 'human' },
    order: [['createdAt', 'DESC']],
  });
  const created = new Date(task.createdAt).getTime();
  return comment ? Math.max(created, new Date(comment.createdAt).getTime()) : created;
}

/** The umbrella's description: what the agent reads as its assignment. Exported for tests. */
export function batchDescription(
  tasks: Array<{ title: string; description: string | null; files: string[] }>,
  intro: string,
): string {
  const parts: string[] = [];
  if (intro.trim()) parts.push(intro.trim());
  parts.push(`Задач в пачке: ${tasks.length}. Сделай их все за один заход.`);
  tasks.forEach((task, index) => {
    const lines = [`## ${index + 1}. ${task.title}`];
    if (task.description?.trim()) lines.push(task.description.trim());
    if (task.files.length > 0) lines.push(`Файлы: ${task.files.join(', ')}`);
    parts.push(lines.join('\n\n'));
  });
  return parts.join('\n\n');
}

/**
 * Copies every attachment of the sources onto the umbrella. One unreadable file is a warning, not a
 * lost batch: the description still names it, so the agent knows something was there.
 */
async function copyAttachments(
  sources: AgentTask[],
  targetTaskId: string,
  warn: (message: string) => void,
): Promise<number> {
  let copied = 0;
  for (const source of sources) {
    for (const attachment of await listTaskAttachments(source.id)) {
      if (copied >= MAX_ATTACHMENTS_PER_TASK) {
        warn(`файл «${attachment.fileName}» задачи ${source.id} не скопирован: в сводной задаче уже ${copied} файлов`);
        continue;
      }
      try {
        if (isWorkerFile(attachment)) {
          await cloneWorkerFile(attachment, targetTaskId);
          copied += 1;
          continue;
        }
        const content = await fs.promises.readFile(attachmentDiskPath(attachment));
        await storeAttachment({
          taskId: targetTaskId,
          fileName: attachment.fileName,
          mimeType: attachment.mimeType,
          content,
          uploadedById: null,
          uploadedByName: attachment.uploadedByName ?? 'workflow',
        });
        copied += 1;
      } catch (error) {
        warn(`файл «${attachment.fileName}» задачи ${source.id} не скопирован: ${(error as Error).message}`);
      }
    }
  }
  return copied;
}

export const tasksBatchNode: NodeTypeDefinition = {
  type: 'agentiz.tasks.batch',
  name: 'Пачка задач',
  description: 'Собирает накопившиеся задачи в одну сводную, когда их набралось N или старшая ждёт дольше X часов',
  docs: tasksBatchDocs,
  category: 'Agentiz',
  kind: 'server',
  ports: { inputs: 1, outputs: ['ready', 'wait'] },
  configSchema: {
    type: 'object',
    properties: {
      projectId: {
        type: 'string',
        title: 'Проект (id)',
        description: 'Пусто = проект из msg.payload.projectId',
      },
      tags: {
        type: 'string',
        title: 'Теги задач',
        description: 'Через запятую: брать задачи хотя бы с одним из них. Пусто = любые новые задачи проекта',
      },
      minCount: {
        type: 'number',
        title: 'Сколько ждать',
        description: `Сколько задач должно накопиться. По умолчанию ${DEFAULT_MIN_COUNT}`,
      },
      maxAgeHours: {
        type: 'number',
        title: 'Или не дольше, часов',
        description: `Если старшая задача ждёт дольше — собрать пачку, сколько бы их ни было. По умолчанию ${DEFAULT_MAX_AGE_HOURS}`,
      },
      settleMinutes: {
        type: 'number',
        title: 'Тишина по задаче, минут',
        description:
          'Брать только задачи, о которых человек столько минут ничего не писал (считая с создания).'
          + ' Пусто или 0 = не ждать',
      },
      limit: {
        type: 'number',
        title: 'Не больше чем',
        description: `Сколько задач максимум в одной пачке. По умолчанию ${DEFAULT_LIMIT}`,
      },
      takenText: {
        type: 'string',
        title: 'Статус взятых задач',
        description: `Текстовый статус, которым помечаются задачи пачки. По умолчанию «${DEFAULT_TAKEN_TEXT}»`,
      },
      title: {
        type: 'string',
        title: 'Название сводной задачи',
        description: 'Шаблон. По умолчанию «Пачка задач: {{payload.count}}»',
      },
      intro: {
        type: 'string',
        title: 'Вступление к описанию',
        description: 'Текст перед списком задач — попадает в промпт агента',
      },
      readyText: {
        type: 'string',
        title: 'Брать только со статусом',
        description:
          'Текстовый статус, который ставит шаг разбора («готово к правке»). Задано — берутся только такие'
          + ' задачи, в любом статусе запуска. Пусто — новые задачи без текстового статуса',
      },
      busyTexts: {
        type: 'string',
        title: 'Ещё занято, если есть статусы',
        description:
          'Через запятую: текстовые статусы задач проекта, при которых новая пачка не собирается.'
          + ' Статус взятых задач проверяется всегда; сюда — например, «публикуется»',
      },
      batchTags: {
        type: 'string',
        title: 'Теги сводной задачи',
        description:
          `Через запятую. По умолчанию «${DEFAULT_BATCH_TAGS}». Задачи с этими тегами в пачку не берутся,`
          + ' и основной граф проекта не должен их подхватывать',
      },
    },
  },
  executor: {
    async execute(ctx: NodeContext): Promise<NodeResult> {
      const previous = (ctx.msg.payload as Record<string, unknown> | undefined) ?? {};
      const projectId = String(ctx.config.projectId ?? previous.projectId ?? '').trim();
      if (!projectId) throw new Error('agentiz.tasks.batch: не указан проект');
      const minCount = Math.floor(positiveNumber(ctx.config.minCount, DEFAULT_MIN_COUNT));
      const maxAgeHours = positiveNumber(ctx.config.maxAgeHours, DEFAULT_MAX_AGE_HOURS);
      const limit = Math.floor(positiveNumber(ctx.config.limit, DEFAULT_LIMIT));
      const takenText = String(ctx.config.takenText ?? '').trim() || DEFAULT_TAKEN_TEXT;
      const batchTags = stringList(ctx.config.batchTags ?? DEFAULT_BATCH_TAGS);
      const wait = (reason: string, extra: Record<string, unknown> = {}): NodeResult => {
        ctx.logger.info(`[agentiz.tasks.batch] проект ${projectId}: ${reason}`);
        return { msg: { ...ctx.msg, payload: { ...previous, projectId, reason, ...extra } }, output: 'wait' };
      };

      // A previous batch still in flight holds the same directory; a second one would only queue
      // behind it and then fight it over the reservation. Its tasks carry the marker until
      // `agentiz.tasks.finish` closes or returns them.
      const busyTexts = [...new Set([takenText, ...stringList(ctx.config.busyTexts)])];
      const inFlight = await AgentTask.count({ where: { projectId, workflowStatus: busyTexts } });
      if (inFlight > 0) {
        return wait(`предыдущая пачка ещё в работе (${inFlight} задач «${busyTexts.join('», «')}»)`, { count: 0 });
      }

      const settleMinutes = positiveNumber(ctx.config.settleMinutes, 0);
      const found = await batchCandidates({
        projectId,
        tags: stringList(ctx.config.tags),
        excludeTags: batchTags,
        // The limit is applied after the quiet filter, or twenty busy tasks would hide the rest.
        limit: settleMinutes > 0 ? CANDIDATE_SCAN : limit,
        readyText: String(ctx.config.readyText ?? '').trim() || null,
      });
      if (found.length === 0) return wait('новых задач нет', { count: 0 });

      let candidates = found;
      if (settleMinutes > 0) {
        const quietSince = Date.now() - settleMinutes * 60_000;
        const settled: AgentTask[] = [];
        for (const task of found) {
          if (settled.length >= limit) break;
          if (await lastHumanWordAt(task) <= quietSince) settled.push(task);
        }
        if (settled.length === 0) {
          return wait(`по задачам ещё пишут: ждём ${settleMinutes} мин тишины`, { count: 0 });
        }
        candidates = settled;
      }

      const oldestAgeMs = Date.now() - new Date(candidates[0].createdAt).getTime();
      const oldEnough = oldestAgeMs >= maxAgeHours * 3_600_000;
      if (candidates.length < minCount && !oldEnough) {
        return wait(`${candidates.length} из ${minCount}, старшей ${Math.floor(oldestAgeMs / 60_000)} мин`, {
          count: candidates.length,
        });
      }

      const count = candidates.length;
      const titleMsg = { ...ctx.msg, payload: { ...previous, projectId, count } };
      const title = renderTemplate(ctx.config.title, titleMsg).trim() || `Пачка задач: ${count}`;

      // Marked first: if anything below fails, the tasks are visibly «в пачке» with no umbrella
      // rather than silently taken twice by the next tick.
      for (const task of candidates) {
        await task.update({ workflowStatus: takenText.slice(0, 250), workflowStatusAt: new Date() });
      }

      // The description is written whole at creation: `task.created` fires from that insert, and a
      // flow listening to it must not read a placeholder.
      const fileNames = new Map<string, string[]>();
      for (const task of candidates) {
        fileNames.set(task.id, (await listTaskAttachments(task.id)).map((attachment) => attachment.fileName));
      }
      const description = batchDescription(
        candidates.map((task) => ({ title: task.title, description: task.description ?? null, files: fileNames.get(task.id) ?? [] })),
        renderTemplate(ctx.config.intro, titleMsg),
      );
      const created = await AgentTaskService.create(
        { projectId, title: title.slice(0, 250), description, tags: batchTags, createdBy: 'flow' },
        { id: null, name: 'workflow' },
      );
      const batchTaskId = String(created.id ?? '');
      if (!batchTaskId) throw new Error('agentiz.tasks.batch: сводная задача создана без id');
      await copyAttachments(candidates, batchTaskId, (message) => ctx.logger.warn(`[agentiz.tasks.batch] ${message}`));

      const tasks = candidates.map((task) => ({ taskId: task.id, title: task.title }));
      ctx.logger.info(
        `[agentiz.tasks.batch] проект ${projectId}: пачка из ${count} задач → сводная задача ${batchTaskId}`
        + (candidates.length < minCount ? ` (старшая ждёт дольше ${maxAgeHours} ч)` : ''),
      );
      return {
        msg: {
          ...ctx.msg,
          payload: {
            ...previous,
            projectId,
            taskId: batchTaskId,
            title,
            batchTaskId,
            count,
            tasks,
            sourceTaskIds: tasks.map((task) => task.taskId),
            takenText,
          },
        },
        output: 'ready',
      };
    },
  },
};

const DEFAULT_QUIET_MINUTES = 60;
const DEFAULT_READY_TEXT = 'ждёт публикации';
const DEFAULT_PUBLISHING_TEXT = 'публикуется';
const DEFAULT_PUBLISHED_TEXT = 'опубликовано';

/**
 * When what is waiting has to go out under a publication window.
 *
 * Releases are at most one window apart while work keeps coming: a task that arrived inside the
 * window of the previous release leaves with its end. One that arrived after a long silence opens a
 * window of its own, so that it can still collect company.
 */
export function publicationDueAt(firstArrivedAt: number, lastPublishedAt: number | null, windowMs: number): number {
  if (lastPublishedAt !== null && firstArrivedAt < lastPublishedAt + windowMs) return lastPublishedAt + windowMs;
  return firstArrivedAt + windowMs;
}

export const tasksQuietNode: NodeTypeDefinition = {
  type: 'agentiz.tasks.quiet',
  name: 'Затишье: пора публиковать',
  description: 'Пропускает дальше, когда сделанное ждёт публикации, работа не идёт и новых задач не было N минут',
  docs: tasksQuietDocs,
  category: 'Agentiz',
  kind: 'server',
  ports: { inputs: 1, outputs: ['ready', 'wait'] },
  configSchema: {
    type: 'object',
    properties: {
      projectId: { type: 'string', title: 'Проект (id)', description: 'Пусто = проект из msg.payload.projectId' },
      tags: {
        type: 'string',
        title: 'Теги новых задач',
        description: 'Через запятую: какие новые задачи сбивают затишье. Пусто = любые задачи проекта',
      },
      quietMinutes: {
        type: 'number',
        title: 'Затишье, минут',
        description: `Сколько минут не должно появляться новых задач. По умолчанию ${DEFAULT_QUIET_MINUTES}`,
      },
      windowHours: {
        type: 'number',
        title: 'Окно публикации, часов',
        description:
          'Задано — вместо затишья: публикуем через столько часов после прошлой публикации (если первая'
          + ' ждущая задача пришла внутри этого окна), иначе через столько часов после её появления.'
          + ' Пусто или 0 = обычное затишье',
      },
      minCount: {
        type: 'number',
        title: 'Или сразу, когда готово задач',
        description: 'Только с окном: столько сделанных задач публикуются, не дожидаясь конца окна',
      },
      publishedText: {
        type: 'string',
        title: 'Статус опубликованных',
        description: `Только с окном: по нему узнаётся прошлая публикация. По умолчанию «${DEFAULT_PUBLISHED_TEXT}»`,
      },
      readyText: {
        type: 'string',
        title: 'Статус «сделано, ждёт публикации»',
        description: `Текстовый статус задач, которые публикуем. По умолчанию «${DEFAULT_READY_TEXT}»`,
      },
      busyTexts: {
        type: 'string',
        title: 'Работа идёт, если есть статусы',
        description: `Через запятую. По умолчанию «${DEFAULT_TAKEN_TEXT}» — пока пачка в работе, не публикуем`,
      },
      publishingText: {
        type: 'string',
        title: 'Статус на время публикации',
        description: `Которым помечаются публикуемые задачи. По умолчанию «${DEFAULT_PUBLISHING_TEXT}»`,
      },
    },
  },
  executor: {
    async execute(ctx: NodeContext): Promise<NodeResult> {
      const previous = (ctx.msg.payload as Record<string, unknown> | undefined) ?? {};
      const projectId = String(ctx.config.projectId ?? previous.projectId ?? '').trim();
      if (!projectId) throw new Error('agentiz.tasks.quiet: не указан проект');
      const quietMinutes = positiveNumber(ctx.config.quietMinutes, DEFAULT_QUIET_MINUTES);
      const readyText = String(ctx.config.readyText ?? '').trim() || DEFAULT_READY_TEXT;
      const publishingText = String(ctx.config.publishingText ?? '').trim() || DEFAULT_PUBLISHING_TEXT;
      const busyTexts = stringList(ctx.config.busyTexts ?? DEFAULT_TAKEN_TEXT);
      const tags = stringList(ctx.config.tags).map((tag) => tag.toLowerCase());
      const wait = (reason: string): NodeResult => {
        ctx.logger.info(`[agentiz.tasks.quiet] проект ${projectId}: ${reason}`);
        return { msg: { ...ctx.msg, payload: { ...previous, projectId, reason } }, output: 'wait' };
      };

      const ready = await AgentTask.findAll({ where: { projectId, workflowStatus: readyText }, order: [['createdAt', 'ASC']] });
      if (ready.length === 0) return wait('публиковать нечего');
      const inFlight = await AgentTask.count({ where: { projectId, workflowStatus: [...busyTexts, publishingText] } });
      if (inFlight > 0) return wait(`работа ещё идёт (${inFlight} задач)`);

      const windowHours = positiveNumber(ctx.config.windowHours, 0);
      if (windowHours > 0) {
        // The umbrella of a batch waits too, but it is not one of the things somebody asked for.
        const asked = ready.filter((task) => tags.length === 0 || tagsOf(task).some((tag) => tags.includes(tag)));
        const counted = asked.length > 0 ? asked : ready;
        const minCount = Math.floor(positiveNumber(ctx.config.minCount, 0));
        if (minCount === 0 || counted.length < minCount) {
          const published = await AgentTask.findOne({
            where: {
              projectId,
              workflowStatus: String(ctx.config.publishedText ?? '').trim() || DEFAULT_PUBLISHED_TEXT,
            },
            order: [['workflowStatusAt', 'DESC']],
          });
          const dueAt = publicationDueAt(
            new Date(counted[0].createdAt).getTime(),
            published?.workflowStatusAt ? new Date(published.workflowStatusAt).getTime() : null,
            windowHours * 3_600_000,
          );
          if (Date.now() < dueAt) {
            return wait(`ждёт ${counted.length}${minCount ? ` из ${minCount}` : ''}, до публикации ${Math.ceil((dueAt - Date.now()) / 60_000)} мин`);
          }
        }
      } else {
        // The newest task that counts as "something new arrived": not the batch umbrella, not one
        // already handled — just the last thing a person asked for.
        const recent = await AgentTask.findAll({
          where: { projectId },
          order: [['createdAt', 'DESC']],
          limit: 50,
        });
        const latest = recent.find((task) => tags.length === 0 || tagsOf(task).some((tag) => tags.includes(tag)));
        if (latest) {
          const quietFor = Date.now() - new Date(latest.createdAt).getTime();
          if (quietFor < quietMinutes * 60_000) {
            return wait(`последняя задача ${Math.floor(quietFor / 60_000)} мин назад, ждём ${quietMinutes}`);
          }
        }
      }

      for (const task of ready) {
        await task.update({ workflowStatus: publishingText.slice(0, 250), workflowStatusAt: new Date() });
      }
      const tasks = ready.map((task) => ({ taskId: task.id, title: task.title }));
      ctx.logger.info(`[agentiz.tasks.quiet] проект ${projectId}: публикуем ${tasks.length} задач`);
      return {
        msg: {
          ...ctx.msg,
          payload: {
            ...previous,
            projectId,
            count: tasks.length,
            tasks,
            titles: tasks.map((task) => `- ${task.title}`).join('\n'),
            sourceTaskIds: tasks.map((task) => task.taskId),
            readyText,
          },
        },
        output: 'ready',
      };
    },
  },
};

export const tasksFinishNode: NodeTypeDefinition = {
  type: 'agentiz.tasks.finish',
  name: 'Закрыть задачи пачки',
  description: 'Закрывает (или возвращает в очередь) все задачи, которые ушли в пачку',
  docs: tasksFinishDocs,
  category: 'Agentiz',
  kind: 'server',
  ports: { inputs: 1, outputs: ['out'] },
  configSchema: {
    type: 'object',
    properties: {
      action: {
        title: 'Что сделать',
        description: '«close» — закрыть (статус done); «return» — снять отметку пачки, чтобы задачи взяла следующая',
        enum: ['close', 'return'],
        default: 'close',
      },
      statusText: {
        type: 'string',
        title: 'Текстовый статус',
        description: `Только для close. По умолчанию «${DEFAULT_CLOSED_TEXT}»`,
      },
      comment: {
        type: 'string',
        title: 'Комментарий в каждую задачу',
        description: 'Шаблон, необязательно: {{payload.summary}}, {{payload.commitUrl}}, {{payload.branch}}',
      },
      returnText: {
        type: 'string',
        title: 'Статус при возврате',
        description: 'Только для return: какой текстовый статус вернуть задачам. Пусто = снять совсем (задачи снова попадут в пачку)',
      },
      includeBatchTask: {
        type: 'boolean',
        title: 'И сводную задачу тоже',
        description: 'Закрыть или вернуть заодно msg.payload.batchTaskId. По умолчанию включено',
        default: true,
      },
    },
  },
  executor: {
    async execute(ctx: NodeContext): Promise<NodeResult> {
      const payload = (ctx.msg.payload as Record<string, unknown> | undefined) ?? {};
      const action = String(ctx.config.action ?? 'close') === 'return' ? 'return' : 'close';
      const statusText = String(ctx.config.statusText ?? '').trim() || DEFAULT_CLOSED_TEXT;
      const returnText = String(ctx.config.returnText ?? '').trim() || null;
      const comment = renderTemplate(ctx.config.comment, ctx.msg).trim();
      const ids = stringList(payload.sourceTaskIds);
      if (ctx.config.includeBatchTask !== false && typeof payload.batchTaskId === 'string') {
        ids.push(payload.batchTaskId);
      }
      if (ids.length === 0) throw new Error('agentiz.tasks.finish: в msg.payload нет sourceTaskIds');

      const finished: string[] = [];
      for (const id of [...new Set(ids)]) {
        const task = await AgentTask.findByPk(id);
        if (!task) {
          ctx.logger.warn(`[agentiz.tasks.finish] задача ${id} не найдена`);
          continue;
        }
        if (action === 'return') {
          // The umbrella is not "returned" anywhere — it was born for this batch; it is cancelled so
          // the board does not keep a second copy of work that will be redone.
          if (id === payload.batchTaskId) {
            if (!RUN_OWNED.has(task.status)) await task.update({ status: 'cancelled', workflowStatus: null });
          } else {
            await task.update({ workflowStatus: returnText, workflowStatusAt: new Date() });
          }
        } else {
          // Instance update: AgentTask's hooks (activity, workflow events) only see that path.
          const update: Record<string, unknown> = { workflowStatus: statusText.slice(0, 250), workflowStatusAt: new Date() };
          if (!RUN_OWNED.has(task.status)) update.status = 'done';
          else ctx.logger.warn(`[agentiz.tasks.finish] задача ${id} в статусе ${task.status} — статус не тронут, только текст`);
          await task.update(update);
        }
        if (comment) {
          await AgentTaskComment.create({
            taskId: task.id,
            authorKind: 'system',
            authorName: 'workflow',
            authorId: null,
            runId: null,
            body: comment,
            externalId: null,
            externalUrl: null,
            // Silent: a flow's bookkeeping must not wake the comment trigger.
            meta: { kind: 'workflow.status', silent: true, workflowRunId: ctx.runId, nodeId: ctx.nodeId },
          });
        }
        finished.push(id);
      }

      ctx.logger.info(`[agentiz.tasks.finish] ${action === 'close' ? 'закрыто' : 'возвращено'}: ${finished.length}`);
      return { msg: { ...ctx.msg, payload: { ...payload, finishedTaskIds: finished, finishAction: action } } };
    },
  },
};
