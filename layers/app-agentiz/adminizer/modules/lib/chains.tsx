import * as React from 'react';
import { ArrowRight, Ban, Check, Clock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { href } from '../../../lib/panel/routeTree';
import { EmptyState, Page, PageHeader } from './page';
import { StatusBadge, statusLabel } from './status';
import { cn } from './ui';

/**
 * «Задача ждёт задачу» in the panel (services/TaskDependencyService.ts):
 * - `ChainsScreen` — the project's graph as a layered diagram, left to right in the order work can
 *   happen: a column is a depth (0 = waits for nothing), an arrow goes from the awaited task to the
 *   one that waits for it.
 * - `TaskDependenciesBlock` — «Ждёт» and «Блокирует» on a task's card.
 *
 * Drawn with plain SVG rather than the workflow canvas: a dependency graph is a few dozen boxes,
 * read-only, and a layout by depth is all it needs.
 */

export type EdgeState = 'waiting' | 'met' | 'blocked';

export interface ChainNode {
  id: string;
  title: string;
  status: string;
  workflowStatus: string | null;
  tags: string[];
  depth: number;
  waiting: boolean;
  blocked: boolean;
}

export interface ChainEdge {
  id: string;
  from: string;
  to: string;
  state: EdgeState;
  condition: string;
  note: string | null;
  blockedReason: string | null;
}

export interface ChainGraph {
  nodes: ChainNode[];
  edges: ChainEdge[];
}

export interface DependencyEdgeView {
  id: string;
  condition: string;
  state: EdgeState;
  note: string | null;
  blockedReason: string | null;
  satisfiedAt?: string | null;
  createdByName?: string | null;
  other: { id: string; title: string; status: string; workflowStatus: string | null } | null;
}

const CONDITION_LABELS: Record<string, string> = {
  done: 'принята',
  settled: 'закрыта',
  approved: 'ответ «да»',
};

const STATE_LABELS: Record<EdgeState, string> = {
  waiting: 'ждёт',
  met: 'готово',
  blocked: 'блок',
};

const NODE_W = 230;
const NODE_H = 64;
const COL_GAP = 90;
const ROW_GAP = 22;
const PAD = 16;

function roleOf(tags: string[]): string | null {
  const role = tags.find((tag) => tag.startsWith('role:'));
  return role ? role.slice(5) : null;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Columns by depth; inside a column, tasks are ordered by the average row of what they wait for. */
export function layoutChains(graph: ChainGraph): {
  positions: Map<string, { x: number; y: number }>;
  width: number;
  height: number;
} {
  const columns = new Map<number, ChainNode[]>();
  for (const node of graph.nodes) {
    const list = columns.get(node.depth) ?? [];
    list.push(node);
    columns.set(node.depth, list);
  }
  const depths = [...columns.keys()].sort((a, b) => a - b);
  const row = new Map<string, number>();
  for (const depth of depths) {
    const list = columns.get(depth)!;
    const score = (node: ChainNode) => {
      const parents = graph.edges.filter((edge) => edge.to === node.id).map((edge) => row.get(edge.from)).filter((value): value is number => value !== undefined);
      return parents.length ? parents.reduce((a, b) => a + b, 0) / parents.length : Number.MAX_SAFE_INTEGER;
    };
    list.sort((a, b) => score(a) - score(b) || a.title.localeCompare(b.title));
    list.forEach((node, index) => row.set(node.id, index));
  }
  const positions = new Map<string, { x: number; y: number }>();
  let maxRows = 0;
  depths.forEach((depth, columnIndex) => {
    const list = columns.get(depth)!;
    maxRows = Math.max(maxRows, list.length);
    list.forEach((node, index) => {
      positions.set(node.id, { x: PAD + columnIndex * (NODE_W + COL_GAP), y: PAD + index * (NODE_H + ROW_GAP) });
    });
  });
  return {
    positions,
    width: PAD * 2 + Math.max(1, depths.length) * NODE_W + Math.max(0, depths.length - 1) * COL_GAP,
    height: PAD * 2 + Math.max(1, maxRows) * NODE_H + Math.max(0, maxRows - 1) * ROW_GAP,
  };
}

function nodeTone(node: ChainNode): string {
  if (node.blocked) return 'stroke-destructive fill-destructive/10';
  if (node.status === 'done') return 'stroke-chart-2 fill-chart-2/10';
  if (node.status === 'running' || node.status === 'queued') return 'stroke-chart-1 fill-chart-1/10';
  if (node.status === 'failed') return 'stroke-destructive fill-destructive/5';
  if (node.status === 'cancelled' || node.status === 'ignored') return 'stroke-muted-foreground fill-muted/40';
  if (node.waiting) return 'stroke-warning fill-warning/10';
  return 'stroke-border fill-background';
}

const EDGE_STROKE: Record<EdgeState, string> = {
  waiting: 'stroke-warning',
  met: 'stroke-chart-2',
  blocked: 'stroke-destructive',
};

const EDGE_FILL: Record<EdgeState, string> = {
  waiting: 'fill-warning',
  met: 'fill-chart-2',
  blocked: 'fill-destructive',
};

const ICON_TONE: Record<EdgeState, string> = {
  waiting: 'agentiz-attention',
  met: 'text-chart-2',
  blocked: 'text-destructive',
};

const EDGE_STATES: EdgeState[] = ['waiting', 'met', 'blocked'];

function edgeTone(state: EdgeState): string {
  return EDGE_STROKE[state];
}

export function ChainsDiagram({ graph, slug, focus }: { graph: ChainGraph; slug: string; focus?: string | null }) {
  const { positions, width, height } = React.useMemo(() => layoutChains(graph), [graph]);
  const [hover, setHover] = React.useState<string | null>(focus ?? null);
  const related = React.useMemo(() => {
    if (!hover) return null;
    const set = new Set([hover]);
    graph.edges.forEach((edge) => {
      if (edge.from === hover) set.add(edge.to);
      if (edge.to === hover) set.add(edge.from);
    });
    return set;
  }, [graph, hover]);

  return (
    <div className="overflow-auto rounded-lg border bg-muted/20">
      <svg width={width} height={height} role="img" aria-label="Диаграмма зависимостей задач">
        <defs>
          {EDGE_STATES.map((state) => (
            <marker key={state} id={`chain-arrow-${state}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" className={EDGE_FILL[state]} />
            </marker>
          ))}
        </defs>
        {graph.edges.map((edge) => {
          const from = positions.get(edge.from);
          const to = positions.get(edge.to);
          if (!from || !to) return null;
          const x1 = from.x + NODE_W;
          const y1 = from.y + NODE_H / 2;
          const x2 = to.x;
          const y2 = to.y + NODE_H / 2;
          const bend = Math.max(40, (x2 - x1) / 2);
          const dim = related && !(related.has(edge.from) && related.has(edge.to));
          return (
            <path
              key={edge.id}
              d={`M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`}
              className={cn('fill-none', edgeTone(edge.state), dim && 'opacity-20')}
              strokeWidth={2}
              strokeDasharray={edge.state === 'waiting' ? '6 4' : undefined}
              markerEnd={`url(#chain-arrow-${edge.state})`}
            >
              <title>
                {`${STATE_LABELS[edge.state]}: условие «${CONDITION_LABELS[edge.condition] ?? edge.condition}»`}
                {edge.note ? ` — ${edge.note}` : ''}
                {edge.blockedReason ? ` — ${edge.blockedReason}` : ''}
              </title>
            </path>
          );
        })}
        {graph.nodes.map((node) => {
          const pos = positions.get(node.id);
          if (!pos) return null;
          const dim = related && !related.has(node.id);
          const role = roleOf(node.tags);
          return (
            <a key={node.id} href={href('project.task', { slug, taskId: node.id })}>
              <g
                transform={`translate(${pos.x} ${pos.y})`}
                className={cn('cursor-pointer', dim && 'opacity-30')}
                onMouseEnter={() => setHover(node.id)}
                onMouseLeave={() => setHover(focus ?? null)}
              >
                <rect width={NODE_W} height={NODE_H} rx={8} strokeWidth={node.id === focus ? 3 : 1.5} className={nodeTone(node)} />
                <text x={10} y={20} className="fill-foreground text-[12px] font-medium">{clip(node.title, 34)}</text>
                <text x={10} y={38} className="fill-muted-foreground text-[11px]">
                  {statusLabel(node.status)}{role ? ` · ${role}` : ''}
                </text>
                <text x={10} y={54} className="fill-muted-foreground text-[10px]">
                  {clip(node.blocked ? 'Заблокирована' : node.workflowStatus ?? '', 40)}
                </text>
                <title>{`${node.title}\n${statusLabel(node.status)}${node.workflowStatus ? `\n${node.workflowStatus}` : ''}`}</title>
              </g>
            </a>
          );
        })}
      </svg>
    </div>
  );
}

function Legend() {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
      <span>Стрелка: от задачи, которую ждут, к той, что ждёт. Слева направо — порядок работы.</span>
      <span className="flex items-center gap-1"><span className="inline-block h-0.5 w-6 border-t-2 border-dashed border-warning" /> ждёт</span>
      <span className="flex items-center gap-1"><span className="inline-block h-0.5 w-6 bg-chart-2" /> готово</span>
      <span className="flex items-center gap-1"><span className="inline-block h-0.5 w-6 bg-destructive" /> заблокировано</span>
    </div>
  );
}

export function ChainsScreen({
  graph,
  slug,
  includeFinished,
  focus,
}: {
  graph: ChainGraph;
  slug: string;
  includeFinished: boolean;
  focus: string | null;
}) {
  const waiting = graph.nodes.filter((node) => node.waiting && !node.blocked).length;
  const blocked = graph.nodes.filter((node) => node.blocked).length;
  const toggle = href('project.chains', { slug }, includeFinished ? {} : { all: '1' });
  return (
    <Page>
      <PageHeader
        title="Цепочки задач"
        meta={[
          <span key="w">{waiting} ждут</span>,
          blocked ? <span key="b" className="agentiz-attention">{blocked} заблокированы</span> : null,
        ]}
        description="Какая задача какую ждёт. Задача, которая ждёт, не запускается, пока не готово всё, чего она ждёт; потом стартует сама."
        actions={
          <Button asChild variant="outline">
            <a href={toggle}>{includeFinished ? 'Только незавершённые' : 'Показать завершённые'}</a>
          </Button>
        }
      />
      {graph.nodes.length === 0 ? (
        <EmptyState
          title="Цепочек нет"
          description="Зависимости задаёт директор (Agent API waitsFor) или администратор (MCP agentiz.taskDependencies)."
        />
      ) : (
        <>
          <Legend />
          <ChainsDiagram graph={graph} slug={slug} focus={focus} />
        </>
      )}
    </Page>
  );
}

function EdgeRow({ edge, slug, direction }: { edge: DependencyEdgeView; slug: string; direction: 'waitsFor' | 'blocks' }) {
  const Icon = { met: Check, blocked: Ban, waiting: Clock }[edge.state];
  return (
    <li className="flex items-start gap-2 px-3 py-2 text-sm">
      <Icon className={cn('mt-0.5 size-4 shrink-0', ICON_TONE[edge.state])} />
      <div className="min-w-0 flex-1">
        {edge.other ? (
          <a href={href('project.task', { slug, taskId: edge.other.id })} className="font-medium hover:underline">
            {edge.other.title}
          </a>
        ) : <span className="text-muted-foreground">(задача удалена)</span>}
        <div className="text-xs text-muted-foreground">
          {direction === 'waitsFor'
            ? `${STATE_LABELS[edge.state]} · условие: ${CONDITION_LABELS[edge.condition] ?? edge.condition}`
            : edge.state === 'met' ? 'уже дождалась' : 'ждёт эту задачу'}
          {edge.note ? ` · ${edge.note}` : ''}
          {edge.blockedReason ? ` · ${edge.blockedReason}` : ''}
        </div>
      </div>
      {edge.other && <StatusBadge status={edge.other.status} className="shrink-0" />}
    </li>
  );
}

/** «Ждёт» / «Блокирует» on a task's card; nothing at all when the task is in no chain. */
export function TaskDependenciesBlock({
  dependencies,
  slug,
  taskId,
}: {
  dependencies?: { waitsFor: DependencyEdgeView[]; waitedBy: DependencyEdgeView[] } | null;
  slug: string;
  taskId: string;
}) {
  const waitsFor = dependencies?.waitsFor ?? [];
  const blocks = dependencies?.waitedBy ?? [];
  if (!waitsFor.length && !blocks.length) return null;
  const open = waitsFor.filter((edge) => edge.state !== 'met').length;
  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Цепочка</h2>
        <a href={href('project.chains', { slug }, { focus: taskId })} className="flex items-center gap-1 text-xs text-muted-foreground hover:underline">
          на диаграмме <ArrowRight className="size-3" />
        </a>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <div>
          <div className="mb-1.5 text-xs font-medium text-muted-foreground">
            Ждёт {waitsFor.length ? `(${open ? `ещё ${open} из ${waitsFor.length}` : 'всё готово'})` : ''}
          </div>
          {waitsFor.length
            ? <ul className="divide-y rounded border">{waitsFor.map((edge) => <EdgeRow key={edge.id} edge={edge} slug={slug} direction="waitsFor" />)}</ul>
            : <p className="text-sm text-muted-foreground">Ничего не ждёт.</p>}
        </div>
        <div>
          <div className="mb-1.5 text-xs font-medium text-muted-foreground">Блокирует {blocks.length ? `(${blocks.length})` : ''}</div>
          {blocks.length
            ? <ul className="divide-y rounded border">{blocks.map((edge) => <EdgeRow key={edge.id} edge={edge} slug={slug} direction="blocks" />)}</ul>
            : <p className="text-sm text-muted-foreground">Её никто не ждёт.</p>}
        </div>
      </div>
    </div>
  );
}
