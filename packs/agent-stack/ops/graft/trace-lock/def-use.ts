export type Value = string | number | boolean | null | readonly Value[] | { readonly [key: string]: Value };
export type Args = Readonly<Record<string, Value>>;
export type Effect = 'none' | 'reversible' | 'irreversible';
export interface TraceStep {
  readonly step: number;
  readonly tool: string;
  readonly args: Args;
  readonly output: Value;
  readonly sideEffect: Effect;
  readonly failed?: boolean;
  readonly operation?: 'DECIDE' | 'GENERATE';
}
type Path = readonly (string | number)[];
interface Origin {
  readonly producer: number | null;
  readonly path: Path;
}
export interface Evidence {
  readonly producer: number;
  readonly outputPath: Path;
  readonly consumer: number;
  readonly argPath: Path;
  readonly value: Value;
}
export type Binding =
  | { kind: 'constant'; value: Value }
  | { kind: 'user_input' | 'copied_output'; source: Origin }
  | { kind: 'transform'; source: Origin; prefix: string; suffix: string }
  | { kind: 'residual_llm' };
export interface Argument {
  readonly path: Path;
  readonly binding: Binding;
}
export interface Node {
  readonly step: number;
  readonly tool: string;
  readonly sideEffect: Effect;
  readonly operation?: 'DECIDE' | 'GENERATE';
  readonly args: readonly Argument[];
}

interface Leaf {
  readonly path: Path;
  readonly value: Value;
}

function leaves(value: Value, path: Path = []): Leaf[] {
  if (value === null || typeof value !== 'object') return [{ path, value }];
  const entries: [string, Value][] = Object.entries<Value>(value).toSorted(([a], [b]) => a < b ? -1 : 1);
  if (!entries.length) return [{ path, value }];
  return entries.flatMap(([key, child]) => leaves(child, [...path, Array.isArray(value) ? Number(key) : key]));
}

interface Candidate extends Leaf {
  readonly producer: number | null;
}

// No fuzzy matching or last-writer wins. A template must have exactly one source
// and a single occurrence, otherwise an automatic rewrite would be speculative.
function bind(value: Value, sources: readonly Candidate[]): Binding {
  const exact = sources.filter(s => s.value === value && value !== null && value !== '');
  const matches = exact.length ? exact : sources.filter(s => typeof s.value === 'string' && s.value.length > 0
    && typeof value === 'string' && value.includes(s.value));
  const hit = matches[0];
  if (!hit) return { kind: 'constant', value };
  if (matches.length !== 1) return { kind: 'residual_llm' };
  const source = { producer: hit.producer, path: hit.path };
  if (exact.length) return { kind: hit.producer === null ? 'user_input' : 'copied_output', source };
  if (typeof value !== 'string' || typeof hit.value !== 'string') return { kind: 'residual_llm' };
  const [prefix, suffix, extra] = value.split(hit.value);
  if (extra !== undefined) return { kind: 'residual_llm' };
  return { kind: 'transform', source, prefix: prefix ?? '', suffix: suffix ?? '' };
}

export function mineDefUse(trace: readonly TraceStep[], inputs: Args = {}) {
  const sources: Candidate[] = leaves(inputs).map(({ path, value }) => ({ path, value, producer: null }));
  const edges: Evidence[] = [];
  const nodes: Node[] = [];
  let previous = -1;
  for (const call of trace) {
    const { step, tool, sideEffect } = call;
    if (!Number.isSafeInteger(step) || step <= previous) throw new Error('steps must increase');
    previous = step;
    if (!['none', 'reversible', 'irreversible'].includes(sideEffect)) throw new Error('unknown side effect');
    if (call.failed && sideEffect === 'none') continue;
    const args = leaves(call.args).map(({ path, value }) => {
      const binding = bind(value, sources);
      if ('source' in binding && binding.source.producer !== null) {
        const { producer, path: outputPath } = binding.source;
        edges.push({ producer, outputPath, consumer: step, argPath: path, value });
      }
      return { path, binding };
    });
    const operation = call.failed ? 'DECIDE' : call.operation;
    nodes.push({ step, tool, sideEffect, args, ...(operation ? { operation } : {}) });
    for (const leaf of leaves(call.output)) sources.push({ ...leaf, producer: step });
  }
  // Slice backwards from the result and every side effect. An unused read cannot
  // remove a write or turn an ambiguous binding into a unique match.
  const live = new Set(nodes.filter(n => n.sideEffect !== 'none').map(n => n.step));
  const last = nodes.at(-1);
  if (last) live.add(last.step);
  for (const edge of edges.toReversed()) if (live.has(edge.consumer)) live.add(edge.producer);
  return { nodes: nodes.filter(n => live.has(n.step)), edges: edges.filter(e => live.has(e.consumer)) };
}
