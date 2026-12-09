import type { Request, Response, Router } from 'express';
import { Op } from 'sequelize';
import { AgentActivity } from '../../models/AgentActivity';
import { AgentApprovalRequest } from '../../models/AgentApprovalRequest';
import type { AgentRun } from '../../models/AgentRun';
import { AgentRole } from '../../models/AgentRole';
import { AgentTask } from '../../models/AgentTask';
import { AgentTaskAttachment } from '../../models/AgentTaskAttachment';
import { AgentTaskService } from '../../services/AgentTaskService';
import {
  ApprovalError,
  ApprovalService,
  HUMAN_REQUEST_TAG,
  normalizeAnswerKinds,
  normalizeOptions,
  REQUEST_SUMMARY_MAX,
} from '../../services/ApprovalService';
import { describeAttachment } from '../taskAttachments';
import {
  WORKER_FILE_SOURCE,
  attachWorkerFiles,
  normalizeWorkerPath,
  parseWorkerFiles,
  runWorkspace,
  sendAttachment,
} from '../workerFiles';
import { AttachmentError } from '../taskAttachments';

/**
 * Requests to people — "спросить человека и пойти дальше" — on the Agent API.
 *
 * An agent that needs a decision, a file or an action from a person files a request and finishes
 * its turn; nothing waits. The request is an `AgentApprovalRequest` carried by a task of its own
 * (tagged `human:request` + `request:<category>`), so it is grouped under its category in the
 * people's inbox, survives runs and deploys, and stays there until somebody answers. The answer
 * (picked option, text, files, a transcribed voice note) is written into that task's thread and
 * read back here by whichever run comes next — typically the director at its next planning.
 *
 * Also here: the project's event feed (`GET /activities`), which is where the routine events of
 * machine-made tasks go instead of a person's phone.
 */

type Scoped = Request & { agentScope?: { run: AgentRun; projectId: string } };

class RequestApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

function sendError(res: Response, error: unknown) {
  const status = error instanceof RequestApiError || error instanceof ApprovalError || error instanceof AttachmentError
    ? error.status
    : (error as { status?: number }).status;
  return res.status(typeof status === 'number' ? status : 500).json({ error: error instanceof Error ? error.message : String(error) });
}

const wrap = (handler: (req: Scoped, res: Response) => Promise<unknown>) =>
  (req: Scoped, res: Response) => handler(req, res).catch((error) => sendError(res, error));

function scope(req: Scoped) {
  if (!req.agentScope) throw new RequestApiError(401, 'Not authenticated');
  return req.agentScope;
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** `request:<category>` — lower case, spaces to dashes, so a tag filter can find a category. */
export function categoryTag(category: string): string {
  return `request:${category.toLowerCase().replace(/\s+/g, '-').slice(0, 60)}`;
}

/** «Директор», «Юрист (A26)» — the roles of the asking run, by their titles in this project. */
async function defaultAskedBy(run: AgentRun): Promise<string> {
  const keys = (run.pipelineSnapshot?.stages ?? []).map((stage) => stage.agentRoleKey).filter(Boolean) as string[];
  if (!keys.length) return 'Агент';
  const roles = await AgentRole.findAll({ where: { projectId: run.projectId, key: { [Op.in]: keys } } });
  const titles = keys.map((key) => roles.find((role) => role.key === key)?.title || key);
  return [...new Set(titles)].join(' + ');
}

function requestDescription(input: { askedBy: string; question: string; summary: string; options: ReturnType<typeof normalizeOptions> }): string {
  const lines = [`Спрашивает: **${input.askedBy}**`, ''];
  if (input.summary) lines.push(`**Кратко:** ${input.summary}`, '');
  lines.push(input.question);
  if (input.options?.length) {
    lines.push('', '**Варианты:**');
    for (const option of input.options) {
      lines.push(`- ${option.label}${option.recommended ? ' — рекомендую' : ''}${option.hint ? ` (${option.hint})` : ''}`);
    }
  }
  lines.push('', 'Ответ — во «Входящих» Agentiz; он придёт в эту задачу.');
  return lines.join('\n');
}

const STATUS_FILTER: Record<string, string[]> = {
  open: ['pending'],
  answered: ['approved', 'rejected'],
  closed: ['approved', 'rejected', 'cancelled', 'expired'],
};

async function requestView(approval: AgentApprovalRequest) {
  const attachments = approval.answerAttachmentIds?.length
    ? await AgentTaskAttachment.findAll({ where: { id: { [Op.in]: approval.answerAttachmentIds } } })
    : [];
  const option = approval.options?.find((item) => item.key === approval.answerOption) ?? null;
  return {
    id: approval.id,
    taskId: approval.taskId,
    category: approval.category,
    askedBy: approval.askedBy,
    title: approval.title,
    question: approval.question ?? approval.message,
    ...(approval.summary ? { summary: approval.summary } : {}),
    options: approval.options ?? [],
    answerKinds: approval.answerKinds ?? [],
    status: approval.status === 'pending' ? 'open' : approval.status,
    requestedByRunId: approval.requestedByRunId,
    createdAt: approval.createdAt,
    files: (await AgentTaskAttachment.findAll({
      where: { taskId: approval.taskId, source: WORKER_FILE_SOURCE },
      order: [['createdAt', 'ASC'], ['id', 'ASC']],
    })).map(describeAttachment),
    answer: approval.status === 'approved' || approval.status === 'rejected'
      ? {
          decision: approval.status,
          option: approval.answerOption,
          optionLabel: option?.label ?? null,
          text: approval.decisionComment,
          answeredAt: approval.decidedAt,
          attachments: attachments.map((item) => ({
            ...describeAttachment(item),
            download: `/tasks/${item.taskId}/attachments/${item.id}`,
          })),
        }
      : null,
  };
}

export function mountRequestRoutes(router: Router, limits: { take(run: AgentRun): () => void }): void {
  /**
   * Ask people: `{question, category, summary?, title?, options?, answer?, askedBy?, priority?}`.
   * `summary` = the short retelling people read first (≤ 2000 characters — longer is a 400, so the
   * agent shortens it in the same turn rather than people getting a cut-off sentence); `question`
   * stays the full text, one tap away.
   * `options` = `[{key,label,hint?,recommended?}]`; `answer` = what may be attached:
   * `["text","files","voice"]` (default `["text"]`); `files` = what people should *see* before
   * answering — paths in the run's worker directory (`"shots/a.png"` or `{path, label}`), pulled
   * from the worker when somebody opens them (lib/workerFiles.ts). Answers 201 with the request.
   */
  router.post('/requests', wrap(async (req, res) => {
    const { run, projectId } = scope(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const question = text(body.question, 20_000);
    if (!question) throw new RequestApiError(400, 'question is required');
    const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
    if (summary.length > REQUEST_SUMMARY_MAX) {
      throw new RequestApiError(400, `summary is ${summary.length} characters — keep the short retelling within ${REQUEST_SUMMARY_MAX}; the full text belongs in question`);
    }
    const category = text(body.category, 80);
    if (!category) throw new RequestApiError(400, 'category is required — the group people see it under («Решения совета»)');
    const options = normalizeOptions(body.options);
    const answerKinds = normalizeAnswerKinds(body.answer ?? body.answerKinds) ?? ['text'];
    const askedBy = text(body.askedBy, 120) || await defaultAskedBy(run);
    const title = text(body.title, 250) || question.split('\n')[0].slice(0, 250);
    // Checked before anything is written: a request whose pictures cannot be shown is worse than a
    // 400 the agent can read and fix in the same turn.
    const files = parseWorkerFiles(body.files);
    if (files.length) {
      const workspace = await runWorkspace(run);
      if (!workspace) {
        throw new RequestApiError(400, 'files: this run has no worker directory — only a `source: worker_workspace` run can name files');
      }
      files.forEach((file) => normalizeWorkerPath(file.path, workspace.path));
    }

    const release = limits.take(run);
    let task: Record<string, unknown>;
    try {
      task = await AgentTaskService.create({
        projectId,
        title,
        description: requestDescription({ askedBy, question, summary, options }),
        tags: [HUMAN_REQUEST_TAG, categoryTag(category)],
        priority: typeof body.priority === 'string' ? body.priority : undefined,
        createdBy: 'agent',
      }, { id: null, name: `agent:${askedBy}` });
    } catch (error) {
      release();
      throw error;
    }
    const taskId = String(task.id);
    await AgentTask.update({ workflowStatus: 'Ждёт ответа', workflowStatusAt: new Date() }, { where: { id: taskId } });
    const { approval } = await ApprovalService.request({
      projectId,
      taskId,
      title,
      message: null,
      category,
      askedBy,
      question,
      summary: summary || null,
      options,
      answerKinds,
      requestedByRunId: run.id,
    });
    await attachWorkerFiles({ taskId, run, files, uploadedByName: askedBy });
    res.status(201).json(await requestView(approval));
  }));

  /**
   * Requests of this project. `status` = open | answered | closed | all (default all);
   * `category`; `since` = ISO date, compared with the answer time for answered ones.
   */
  router.get('/requests', wrap(async (req, res) => {
    const { projectId } = scope(req);
    const where: Record<string | symbol, unknown> = { projectId };
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    if (status !== 'all') {
      const statuses = STATUS_FILTER[status];
      if (!statuses) throw new RequestApiError(400, 'status: open | answered | closed | all');
      where.status = { [Op.in]: statuses };
    }
    if (typeof req.query.category === 'string' && req.query.category) where.category = req.query.category;
    if (typeof req.query.since === 'string' && req.query.since) {
      const since = new Date(req.query.since);
      if (Number.isNaN(since.getTime())) throw new RequestApiError(400, 'since must be an ISO date');
      where[Op.or] = [{ decidedAt: { [Op.gte]: since } }, { createdAt: { [Op.gte]: since } }];
    }
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const rows = await AgentApprovalRequest.findAll({ where, order: [['updatedAt', 'DESC']], limit });
    res.json({ total: rows.length, items: await Promise.all(rows.map(requestView)) });
  }));

  router.get('/requests/:id', wrap(async (req, res) => {
    const { projectId } = scope(req);
    const approval = await AgentApprovalRequest.findByPk(String(req.params.id));
    if (!approval || approval.projectId !== projectId) throw new RequestApiError(404, 'Request not found');
    res.json(await requestView(approval));
  }));

  /**
   * Name files of the run's worker directory on a task of this project — a report's screenshots, a
   * recording of what was built: `{files: ["shots/a.png", {path, label}]}`. Nothing is uploaded;
   * people's clients pull each file from the worker when they open it. Answers the attachments.
   */
  router.post('/tasks/:taskId/files', wrap(async (req, res) => {
    const { run, projectId } = scope(req);
    const task = await AgentTask.findByPk(String(req.params.taskId));
    if (!task || task.projectId !== projectId) throw new RequestApiError(404, 'Task not found');
    const files = parseWorkerFiles((req.body ?? {}).files);
    if (!files.length) throw new RequestApiError(400, 'files is required');
    const rows = await attachWorkerFiles({ taskId: task.id, run, files, uploadedByName: await defaultAskedBy(run) });
    res.status(201).json({ items: rows.map(describeAttachment) });
  }));

  /** The bytes of one attachment of a task of this project (a file or voice note from an answer). */
  router.get('/tasks/:taskId/attachments/:attachmentId', wrap(async (req, res) => {
    const { projectId } = scope(req);
    const task = await AgentTask.findByPk(String(req.params.taskId));
    if (!task || task.projectId !== projectId) throw new RequestApiError(404, 'Task not found');
    const attachment = await AgentTaskAttachment.findByPk(String(req.params.attachmentId));
    if (!attachment || attachment.taskId !== task.id) throw new RequestApiError(404, 'Attachment not found');
    await sendAttachment(res, attachment, { disposition: 'attachment' });
  }));

  /**
   * The project's event feed, newest first: runs finished/failed, pushes, requests decided. This
   * is where routine events of machine-made tasks go instead of a person's phone. `since` = ISO
   * date, `types` = comma list (`run.failed,run.succeeded`), `limit` ≤ 500.
   */
  router.get('/activities', wrap(async (req, res) => {
    const { projectId } = scope(req);
    const where: Record<string, unknown> = { projectId };
    if (typeof req.query.since === 'string' && req.query.since) {
      const since = new Date(req.query.since);
      if (Number.isNaN(since.getTime())) throw new RequestApiError(400, 'since must be an ISO date');
      where.createdAt = { [Op.gte]: since };
    }
    const types = typeof req.query.types === 'string' ? req.query.types.split(',').map((t) => t.trim()).filter(Boolean) : [];
    if (types.length) where.type = { [Op.in]: types };
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
    const rows = await AgentActivity.findAll({ where, order: [['createdAt', 'DESC']], limit });
    res.json({
      total: rows.length,
      items: rows.map((row) => ({
        id: row.id, type: row.type, kind: row.kind, title: row.title, body: row.body,
        taskId: row.taskId, runId: row.runId, createdAt: row.createdAt,
      })),
    });
  }));
}
