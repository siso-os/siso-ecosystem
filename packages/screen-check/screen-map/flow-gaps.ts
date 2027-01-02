export const FLOW_GAP_RULES = {
  'no-way-out': { weight: 6, description: 'A fault leaves the user without a recovery path.' },
  'no-way-in': { weight: 6, description: 'No entry point reaches this screen.' },
  'no-way-back': { weight: 12, description: 'The user cannot return from a reversible transition.' },
  'no-fault': { weight: 3, description: 'A write has no path to a fault screen.' },
  'waits-on-other': { weight: 2, description: 'Only another party can resolve the fault and the user has no alternative.' },
  'no-test': { weight: 3, description: 'No test covers this screen.' },
  'thin-test': { weight: 1, description: 'Tests cover underlying code without checking the visible screen.' },
  'no-picture': { weight: 2, description: 'A required screenshot is missing.' },
  'off-map': { weight: 3, description: 'A referenced screen is missing from the flow.' },
  'no-end': { weight: 1, description: 'The path stops without an outcome.' },
} as const;
export type FlowGapRule = keyof typeof FLOW_GAP_RULES;
export interface FlowGap {
  readonly rule: FlowGapRule;
  readonly id: string;
  readonly weight: number;
  readonly description: string;
}
export interface FlowNode {
  readonly id: string;
  readonly fault?: boolean;
  readonly writes?: boolean;
  readonly terminal?: boolean;
  /** References to tests of visible behavior and tests of underlying code, respectively. */
  readonly tests?: readonly string[];
  readonly indirectTests?: readonly string[];
  /** Screenshot references by view name. */
  readonly pictures?: Readonly<Record<string, string>>;
}
export interface FlowEdge {
  readonly from: string;
  readonly to: string;
  /** A detour must offer a path back to the source without relying on a fault or an external event. */
  readonly requiresReturn?: boolean;
  readonly waitsOnOther?: boolean;
}
export interface FlowGraph {
  readonly entries: readonly string[];
  readonly nodes: readonly FlowNode[];
  readonly edges: readonly FlowEdge[];
}
export interface FlowGapOptions {
  /** Compare against the full inventory, including screens with no edges. */
  readonly screens?: readonly { readonly id: string }[];
  /** By default one screenshot in any view suffices. */
  readonly views?: readonly string[];
}

function reach(starts: readonly string[], paths: ReadonlyMap<string, readonly FlowEdge[]>): Set<string> {
  const seen = new Set(starts);
  for (const id of seen) for (const edge of paths.get(id) ?? []) seen.add(edge.to);
  return seen;
}

const present = (ref: string): boolean => ref.trim().length > 0;

/** A transition to a fault node models failure. A transition out models recovery or an external wait. */
export function findFlowGaps(graph: FlowGraph, opts: FlowGapOptions = {}): FlowGap[] {
  const gaps: FlowGap[] = [];
  const add = (rule: FlowGapRule, id: string): void => { gaps.push({ rule, id, ...FLOW_GAP_RULES[rule] }); };
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const referenced = new Set([...graph.entries, ...(opts.screens ?? []).map(screen => screen.id)]);
  const paths = new Map<string, FlowEdge[]>(), returns = new Map<string, FlowEdge[]>();
  for (const id of nodes.keys()) { paths.set(id, []); returns.set(id, []); }
  for (const edge of graph.edges) {
    referenced.add(edge.from).add(edge.to);
    const target = nodes.get(edge.to);
    if (!target) continue;
    paths.get(edge.from)?.push(edge);
    if (!target.fault && !edge.waitsOnOther) returns.get(edge.from)?.push(edge);
  }
  for (const id of referenced) if (!nodes.has(id)) add('off-map', id);
  const reached = reach(graph.entries, paths);
  for (const node of graph.nodes) {
    const { id, pictures = {} } = node, next = paths.get(id) ?? [];
    if (!reached.has(id)) add('no-way-in', id);
    if (!node.terminal && next.length === 0) add(node.fault ? 'no-way-out' : 'no-end', id);
    if (node.fault && next.length && next.every(edge => edge.waitsOnOther)) add('waits-on-other', id);
    if (next.some(edge => edge.requiresReturn && !reach([edge.to], returns).has(id))) add('no-way-back', id);
    if (node.writes && !next.some(edge => nodes.get(edge.to)?.fault)) add('no-fault', id);
    if (!node.tests?.some(present)) add(node.indirectTests?.some(present) ? 'thin-test' : 'no-test', id);
    const views = opts.views;
    if (views?.length ? views.some(view => !present(pictures[view] ?? '')) : !Object.values(pictures).some(present)) add('no-picture', id);
  }
  return gaps;
}
