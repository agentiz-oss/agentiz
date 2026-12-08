import type { IMcpTool } from '@nodeknit/app-mcp';
import { AgentTask } from '../models/AgentTask';
import { TaskDependencyService } from '../services/TaskDependencyService';

type Params = Record<string, unknown>;

function objectParams(params: unknown): Params {
  return params && typeof params === 'object' && !Array.isArray(params) ? params as Params : {};
}

function stringParam(params: Params, name: string): string | undefined {
  const value = params[name];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * «Задача ждёт задачу» over MCP — the same operations the director has in the Agent API
 * (`/dependencies`, `/tasks/:id/dependencies`), for an administrator or an outside assistant.
 */
const taskDependenciesTool: IMcpTool = {
  name: 'agentiz.taskDependencies', group: 'agentiz-actions',
  shortDescription: 'Lists, adds or removes task dependencies («задача ждёт задачу»).',
  description: 'Task dependencies: a task with an unmet dependency is not started by any agentiz.task.trigger'
    + ' (its events are dropped before rounds are counted); when the last one is met Agentiz emits'
    + ' agentiz.task.released once, which a workflow listens to in order to start it.'
    + ' operation=overview {projectId} — every waiting/blocked task with what it waits for, plus bottlenecks.'
    + ' operation=list {taskId} — waitsFor and waitedBy of one task.'
    + ' operation=add {taskId, waitsFor:[{taskId|approvalId, condition?: done|settled|approved, note?}]} — cycles are refused.'
    + ' operation=remove {taskId, awaitedTaskId?} — without awaitedTaskId removes all; a task left with nothing'
    + ' to wait for is released. operation=check {taskId?} — re-judge one task, or sweep the whole server.',
  mode: 'protected',
  inputSchema: {
    type: 'object',
    required: ['operation'],
    properties: {
      operation: { type: 'string', enum: ['overview', 'list', 'add', 'remove', 'check'] },
      projectId: { type: 'string' },
      taskId: { type: 'string', description: 'The task that waits.' },
      awaitedTaskId: { type: 'string', description: 'remove: the task to stop waiting for.' },
      waitsFor: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            taskId: { type: 'string' },
            approvalId: { type: 'string' },
            condition: { type: 'string', enum: ['done', 'settled', 'approved'] },
            note: { type: 'string' },
          },
        },
      },
      includeReleased: { type: 'boolean', description: 'overview: include tasks already released.' },
      actor: { type: 'string', description: 'Recorded in the task thread. Defaults to "mcp".' },
    },
  },
  async handler(params) {
    const payload = objectParams(params);
    const operation = stringParam(payload, 'operation');
    const actor = { name: stringParam(payload, 'actor') ?? 'mcp' };
    const taskId = stringParam(payload, 'taskId');
    const needTask = () => {
      if (!taskId) throw new Error('taskId is required');
      return taskId;
    };
    switch (operation) {
      case 'overview': {
        const projectId = stringParam(payload, 'projectId')
          ?? (taskId ? (await AgentTask.findByPk(taskId))?.projectId : undefined);
        if (!projectId) throw new Error('projectId is required');
        return TaskDependencyService.overview(projectId, { includeReleased: payload.includeReleased === true });
      }
      case 'list':
        return TaskDependencyService.list(needTask());
      case 'add':
        return { waitsFor: await TaskDependencyService.add(needTask(), payload.waitsFor, actor) };
      case 'remove':
        return { waitsFor: await TaskDependencyService.remove(needTask(), stringParam(payload, 'awaitedTaskId') ?? null, actor) };
      case 'check':
        if (taskId) return { taskId, released: await TaskDependencyService.evaluateTask(taskId) };
        return { released: await TaskDependencyService.sweep() };
      default:
        throw new Error(`Unsupported operation: ${String(operation)}`);
    }
  },
};

export const agentizTaskDependencyMcpTools: IMcpTool[] = [taskDependenciesTool];
