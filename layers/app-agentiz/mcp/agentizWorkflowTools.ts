import type { IMcpTool } from '@nodeknit/app-mcp';
import type { WorkflowSpec } from '@nodeknit/app-workflow';
import { workflowAdminApi, workflowEngine } from '../lib/workflow/engineBridge';

/**
 * Workflow tools: the same `WorkflowAdminApi` the canvas talks to, exposed to agents.
 *
 * Two rules from the design (`.ai-notes/workflow-lowcode-plan-v2.md`) shape this file. There is no
 * "run the workflow" verb — a flow runs because one of its triggers fired, and the only manual
 * gesture is firing *one named trigger node*, which is a debugging entry, not an operating one.
 * And validation errors have to travel in the message: an agent writing a spec sees nothing else.
 */

type Params = Record<string, unknown>;

const DEFAULT_PROVIDER = 'agentiz';
const RUN_LIMIT_DEFAULT = 10;

function objectParams(params: unknown): Params {
  return params !== null && typeof params === 'object' && !Array.isArray(params) ? params as Params : {};
}

function stringParam(params: Params, name: string): string | undefined {
  const value = params[name];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function requireString(params: Params, name: string): string {
  const value = stringParam(params, name);
  if (!value) throw new Error(`${name}:string is required`);
  return value;
}

function providerOf(params: Params): string {
  return stringParam(params, 'providerId') ?? DEFAULT_PROVIDER;
}

/** Ajv-less: the spec's own shape is checked by the engine, this only refuses obvious garbage. */
function specParam(params: Params): WorkflowSpec {
  const spec = params.spec;
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('spec:object is required (the whole graph: {id, name, active, nodes[], edges[]})');
  }
  const candidate = spec as Partial<WorkflowSpec>;
  if (!candidate.id) throw new Error('spec.id is required — save replaces one existing workflow');
  if (!Array.isArray(candidate.nodes) || !Array.isArray(candidate.edges)) {
    throw new Error('spec.nodes[] and spec.edges[] are required');
  }
  return candidate as WorkflowSpec;
}

/** The engine throws a plain Error with `problems` attached; MCP shows only the message. */
function describeSaveError(error: unknown): never {
  const problems = (error as { problems?: Array<{ nodeId?: string; message: string }> }).problems;
  if (problems?.length) {
    const detail = problems.map((p) => (p.nodeId ? `[${p.nodeId}] ${p.message}` : p.message)).join('; ');
    throw new Error(`Workflow spec is invalid: ${detail}`);
  }
  throw error;
}

const workflowsTool: IMcpTool = {
  name: 'agentiz.workflows', group: 'agentiz',
  shortDescription: 'Lists workflows (low-code graphs) with their active state.',
  description: 'Read-only list of workflow graphs: id, name, whether its triggers are armed (active), the owning project when there is one, and whether this provider allows editing.',
  mode: 'public',
  inputSchema: {
    type: 'object',
    properties: {
      projectId: { type: 'string', description: 'only the workflows bound to this project' },
    },
  },
  async handler(params) {
    const projectId = stringParam(objectParams(params), 'projectId');
    const all = await workflowAdminApi().listSpecs();
    const items = projectId ? all.filter((spec) => spec.entity?.id === projectId) : all;
    return { count: items.length, items };
  },
};

const workflowDetailsTool: IMcpTool = {
  name: 'agentiz.workflowDetails', group: 'agentiz',
  shortDescription: 'One workflow: its graph, lint problems and recent runs.',
  description: 'Read-only. Returns the whole graph, the validation problems it currently has (the same ones that would refuse a save) and its most recent runs with their node-by-node trace. Pass runId to get one run instead.',
  mode: 'public',
  inputSchema: {
    type: 'object',
    properties: {
      specId: { type: 'string' },
      providerId: { type: 'string', description: `defaults to "${DEFAULT_PROVIDER}"` },
      runId: { type: 'string', description: 'return this single run instead of the workflow' },
      runLimit: { type: 'number' },
    },
  },
  async handler(params) {
    const payload = objectParams(params);
    const api = workflowAdminApi();

    const runId = stringParam(payload, 'runId');
    if (runId) {
      const run = await api.getRun(runId);
      if (!run) throw new Error(`Workflow run ${runId} not found`);
      return { run };
    }

    const specId = requireString(payload, 'specId');
    const runLimit = typeof payload.runLimit === 'number' ? Math.max(1, Math.min(50, Math.floor(payload.runLimit))) : RUN_LIMIT_DEFAULT;
    const details = await api.getSpec(providerOf(payload), specId, runLimit);
    if (!details) throw new Error(`Workflow ${specId} not found`);
    return details;
  },
};

const workflowSchemaTool: IMcpTool = {
  name: 'agentiz.workflowSchema', group: 'agentiz',
  shortDescription: 'Self-description for writing workflow graphs: node palette, per-node docs, config schemas, events.',
  description: 'Read-only. Everything needed to write a valid graph for agentiz.manageWorkflow: the spec shape, every registered node type with its ports, config JSON schema and its own configuration guide (`docs`, written by the module that registered the node), the event catalogue a trigger node can name, and a worked example. The counterpart of agentiz.pipelineSpecSchema for workflows.',
  mode: 'public',
  inputSchema: {
    type: 'object',
    properties: {
      withDocs: {
        type: 'boolean',
        description: 'include each node type\'s configuration guide (default true; false returns only ids and schemas)',
      },
    },
  },
  async handler(params) {
    const withDocs = objectParams(params).withDocs !== false;
    const describe = await workflowAdminApi().describe();
    return {
      spec: {
        shape: {
          id: 'string (assigned on create)',
          name: 'string',
          active: 'boolean — false keeps the triggers disarmed',
          version: 'number — bumped on every save, do not set by hand',
          nodes: '[{ id, type, name?, config?, ui?: {x, y} }]',
          edges: '[{ from, fromPort?, to }]',
          entity: '{ model: "AgentProject", id } — which project the workflow belongs to. Descriptive: it drives the project section and the list filter, not which events reach a trigger. Set it with projectId on agentiz.manageWorkflow create; omitting it on save keeps the stored binding, null clears it.',
        },
        rules: [
          'Ports are named: `fromPort` must be one of the source type\'s outputs; omitted means its first one.',
          'A trigger node takes no incoming edges. Fan-in is allowed: two branches (two trigger inputs, two failure paths) may converge on one node. Fan-out is not: two edges out of the *same* port are refused — two edges out of *different* ports of one node (`succeeded` vs `failed`) are normal and are not fan-out.',
          'The graph must be acyclic.',
          'ui.x/ui.y are optional — the canvas lays a graph out on its own.',
          'Saving is deploying: the triggers of an active workflow are rearmed immediately, running instances keep their version.',
        ],
      },
      nodeTypes: withDocs
        ? describe.nodeTypes
        : describe.nodeTypes.map(({ docs: _docs, ...rest }) => rest),
      events: describe.events,
      documentation: {
        perNode: 'Each node type carries its own guide: `docs` above, and the same text as an article `docsId` in the panel documentation (/dashboard/docs/<docsId>). A module that adds a node type ships its documentation with it.',
        overview: 'Panel article "Воркфлоу: как собрать" — app-agentiz.workflows.',
      },
      // A whole valid graph, not a fragment: the shape above says what is allowed, this says what a
      // working flow looks like — including the port name, which is the field most often guessed.
      example: {
        description: 'Задача со словом «выполни» или тегом todo уходит в пайплайн; ветка «мимо» никуда не ведёт.',
        create: { action: 'create', name: 'Задача → «выполни»/todo → пайплайн', projectId: '<projectId>' },
        save: {
          action: 'save',
          spec: {
            id: '<id from create>',
            name: 'Задача → «выполни»/todo → пайплайн',
            active: true,
            nodes: [
              { id: 'arrived', type: 'agentiz.task.trigger', config: { event: 'agentiz.task.created', projectId: '<projectId>' } },
              { id: 'worth', type: 'agentiz.task.match', config: { keywords: 'выполни', tags: 'todo', fields: 'both', require: 'any' } },
              { id: 'run', type: 'agentiz.pipeline', config: { trigger: 'sync' } },
            ],
            edges: [
              { from: 'arrived', to: 'worth' },
              { from: 'worth', fromPort: 'match', to: 'run' },
            ],
          },
        },
      },
    };
  },
};

const manageWorkflowTool: IMcpTool = {
  name: 'agentiz.manageWorkflow', group: 'agentiz-actions',
  groupDescription: 'State-changing Agentiz operations. Inspect the target first and call deliberately.',
  shortDescription: 'Creates, saves, activates, deactivates or deletes a workflow.',
  description: 'Writes a workflow graph. `create` makes an empty inactive one, `save` replaces the whole graph (call agentiz.workflowSchema first; validation errors come back naming the offending nodes), `activate`/`deactivate` arm and disarm its triggers, `delete` removes it. Activating a workflow means it starts reacting to real events — it can create pipeline runs on its own.',
  mode: 'protected',
  inputSchema: {
    type: 'object',
    required: ['action'],
    properties: {
      action: { type: 'string', enum: ['create', 'save', 'activate', 'deactivate', 'delete'] },
      providerId: { type: 'string', description: `defaults to "${DEFAULT_PROVIDER}"` },
      specId: { type: 'string' },
      name: { type: 'string', description: 'for create' },
      projectId: {
        type: 'string',
        description: 'for create: bind the workflow to this Agentiz project (label + project screen filter)',
      },
      spec: { type: 'object', description: 'for save: the whole graph' },
    },
  },
  async handler(params) {
    const payload = objectParams(params);
    const api = workflowAdminApi();
    const providerId = providerOf(payload);
    const action = requireString(payload, 'action');

    if (action === 'create') {
      const projectId = stringParam(payload, 'projectId');
      return {
        spec: await api.createSpec(providerId, {
          name: stringParam(payload, 'name') ?? 'Новый воркфлоу',
          entity: projectId ? { model: 'AgentProject', id: projectId } : undefined,
        }),
      };
    }

    if (action === 'save') {
      const spec = specParam(payload);
      try {
        const saved = await api.saveSpec(providerId, spec);
        return { spec: saved, problems: api.validate(saved) };
      } catch (error) {
        return describeSaveError(error);
      }
    }

    if (action === 'activate' || action === 'deactivate') {
      const specId = requireString(payload, 'specId');
      const current = await api.getSpec(providerId, specId, 0);
      if (!current) throw new Error(`Workflow ${specId} not found`);
      try {
        // Through saveSpec on purpose: activating validates the graph and rebinds the triggers,
        // so an unfinished workflow cannot be armed by flipping a flag.
        const saved = await api.saveSpec(providerId, { ...current.spec, active: action === 'activate' });
        return { spec: saved };
      } catch (error) {
        return describeSaveError(error);
      }
    }

    if (action === 'delete') {
      await api.deleteSpec(providerId, requireString(payload, 'specId'));
      return { ok: true };
    }

    throw new Error(`Unknown action "${action}"`);
  },
};

const fireWorkflowTriggerTool: IMcpTool = {
  name: 'agentiz.fireWorkflowTrigger', group: 'agentiz-actions',
  shortDescription: 'Fires one trigger node by hand (the canvas\'s ▶ button).',
  description: 'Debugging entry point: runs the branch hanging off one named trigger node, optionally with a msg to inject. There is deliberately no "run the whole workflow" verb — in production a workflow only runs because a real trigger fired. The branch does whatever it does, including starting pipeline runs.',
  mode: 'protected',
  inputSchema: {
    type: 'object',
    required: ['specId', 'nodeId'],
    properties: {
      specId: { type: 'string' },
      nodeId: { type: 'string', description: 'id of the trigger node to fire' },
      providerId: { type: 'string', description: `defaults to "${DEFAULT_PROVIDER}"` },
      msg: { type: 'object', description: 'starting msg, e.g. {"payload":{"taskId":"..."}}' },
    },
  },
  async handler(params) {
    const payload = objectParams(params);
    const providerId = providerOf(payload);
    const specId = requireString(payload, 'specId');
    const nodeId = requireString(payload, 'nodeId');

    const engine = workflowEngine();
    if (!engine) throw new Error('Workflow engine is not running (is app-workflow enabled?)');
    const spec = await engine.getSpec(providerId, specId);
    if (!spec) throw new Error(`Workflow ${specId} not found`);
    const node = spec.nodes.find((item) => item.id === nodeId);
    if (!node) throw new Error(`Workflow ${specId} has no node "${nodeId}"`);
    // Refused rather than started from "the entry node": a flow with two triggers would otherwise
    // silently run the wrong branch, and the run's own trigger field would name a node that is not
    // a trigger.
    if (engine.registry.get(node.type)?.kind !== 'trigger') {
      throw new Error(`Node "${nodeId}" is a ${node.type}, not a trigger node`);
    }

    const msg = payload.msg && typeof payload.msg === 'object' && !Array.isArray(payload.msg)
      ? payload.msg as Record<string, unknown>
      : undefined;
    return { run: await workflowAdminApi().startRun(providerId, specId, msg, nodeId) };
  },
};

const cancelWorkflowRunTool: IMcpTool = {
  name: 'agentiz.cancelWorkflowRun', group: 'agentiz-actions',
  shortDescription: 'Cancels an unfinished workflow run.',
  description: 'Stops one workflow run — a graph that is walking, waiting for an external result or deferred. Pipeline runs it already started are not cancelled by this (use agentiz.cancelRun for those).',
  mode: 'protected',
  inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } },
  async handler(params) {
    const payload = objectParams(params);
    const runId = requireString(payload, 'runId');
    const api = workflowAdminApi();
    await api.cancelRun(runId);
    return { run: await api.getRun(runId) };
  },
};

const manageWorkflowVariablesTool: IMcpTool = {
  name: 'agentiz.manageWorkflowVariables', group: 'agentiz-actions',
  shortDescription: 'Lists, defines, sets, deletes or runs the workflow variables of a project.',
  description: 'Workflow variables are knobs a graph reads as `{{vars.<key>}}` in a node config (a whole-string reference keeps the type: number/boolean). `list` shows them; `define` creates or redefines one ({key, type: number|text|boolean|action, value, label, description, min, max, agentWritable}); `set` writes a value within its bounds; `delete` removes it; `run` fires an `action` variable (value {specId, nodeId} — a trigger of a workflow of the same project). A write takes effect on the next node execution and rebinds triggers (cron intervals). A run\'s agent changes them through the Agent API only where agentWritable is true.',
  mode: 'protected',
  inputSchema: {
    type: 'object',
    required: ['operation', 'projectId'],
    properties: {
      operation: { type: 'string', enum: ['list', 'define', 'set', 'delete', 'run'] },
      projectId: { type: 'string' },
      key: { type: 'string' },
      type: { type: 'string', enum: ['number', 'text', 'boolean', 'action'] },
      value: { description: 'define/set: the value; for an action {specId, nodeId}' },
      label: { type: 'string' },
      description: { type: 'string' },
      min: { type: 'number' },
      max: { type: 'number' },
      agentWritable: { type: 'boolean' },
      payload: { type: 'object', description: 'run: extra payload for the started msg' },
    },
  },
  async handler(params) {
    const payload = objectParams(params);
    const operation = requireString(payload, 'operation');
    const projectId = requireString(payload, 'projectId');
    const vars = await import('../lib/workflow/variables');
    if (operation === 'list') return { items: await vars.listVariables(projectId) };
    const key = requireString(payload, 'key');
    if (operation === 'define') {
      return { variable: await vars.defineVariable(projectId, {
        key,
        type: requireString(payload, 'type') as any,
        value: payload.value,
        label: stringParam(payload, 'label'),
        description: typeof payload.description === 'string' ? payload.description : undefined,
        min: typeof payload.min === 'number' ? payload.min : undefined,
        max: typeof payload.max === 'number' ? payload.max : undefined,
        agentWritable: typeof payload.agentWritable === 'boolean' ? payload.agentWritable : undefined,
      }, 'mcp') };
    }
    if (operation === 'set') return vars.setVariable(projectId, key, payload.value, 'mcp');
    if (operation === 'delete') return { deleted: await vars.deleteVariable(projectId, key) };
    if (operation === 'run') {
      const extra = payload.payload && typeof payload.payload === 'object' && !Array.isArray(payload.payload) ? payload.payload as Record<string, unknown> : undefined;
      return vars.runAction(projectId, key, { payload: extra });
    }
    throw new Error('operation must be one of: list, define, set, delete, run');
  },
};

export const agentizWorkflowMcpTools: IMcpTool[] = [
  manageWorkflowVariablesTool,
  workflowsTool,
  workflowDetailsTool,
  workflowSchemaTool,
  manageWorkflowTool,
  fireWorkflowTriggerTool,
  cancelWorkflowRunTool,
];
