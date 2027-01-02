import { createHash } from 'node:crypto';
import { mineDefUse, type Args, type TraceStep, type Node } from './def-use.ts';

export interface BranchCoverage {
  /** The required set comes from the workflow contract, independently of recorded successes. */
  readonly required: readonly string[];
  readonly observed: readonly string[];
}
export interface CompileOptions {
  readonly inputs?: Args;
  readonly coverage?: Readonly<Record<number, BranchCoverage>>;
}

function classify(node: Node): 'EXECUTE' | 'DECIDE' | 'GENERATE' {
  if (node.operation) return node.operation;
  return node.args.some(arg => arg.binding.kind === 'residual_llm') ? 'DECIDE' : 'EXECUTE';
}

function covered(history: BranchCoverage | undefined): boolean {
  if (!history?.required.length) return false;
  return history.required.every(branch => branch.trim() && history.observed.includes(branch));
}

// Emit only bindings, never historical outputs or the evidence log. Keys are
// represented by path values and all literals are encoded as JSON.
function emit(nodes: readonly Node[]): string {
  const plan = JSON.stringify(nodes);
  return `export default async function run(tools, inputs = {}) {
  const outputs = new Map();
  const read = (object, key) => {
    if (object == null || !Object.hasOwn(object, key)) throw new Error("missing binding " + key);
    return object[key];
  };
  const plan = ${plan};
  let result;
  for (const node of plan) {
    const args = Object.create(null);
    for (const { path, binding } of node.args) {
      let value = binding.value;
      if (binding.source) {
        const { producer, path: sourcePath } = binding.source;
        const root = producer === null ? inputs : outputs.get(producer);
        value = sourcePath.reduce(read, root);
        if (binding.kind === "transform") value = binding.prefix + value + binding.suffix;
      }
      let target = args;
      for (let i = 0; i < path.length; i++) {
        const key = path[i];
        if (i === path.length - 1) target[key] = value;
        else target = target[key] ??= typeof path[i + 1] === "number" ? [] : Object.create(null);
      }
    }
    result = await read(tools, node.tool)(args);
    outputs.set(node.step, result);
  }
  return result;
}
`;
}

export function compileTrace(trace: readonly TraceStep[], options: CompileOptions = {}) {
  const { nodes, edges } = mineDefUse(trace, options.inputs);
  const ir = nodes.map(node => Object.assign({}, node, { op: classify(node) }));
  const blocked = ir.filter(n => n.sideEffect === 'irreversible' && !covered(options.coverage?.[n.step]));
  if (blocked.length) {
    return { ok: false, reason: 'INCOMPLETE_COVERAGE', steps: blocked.map(n => n.step), ir, edges } as const;
  }
  const residual = ir.filter(n => n.op !== 'EXECUTE');
  if (residual.length || !ir.length) {
    return { ok: false, reason: 'REQUIRES_DECISION', steps: residual.map(n => n.step), ir, edges } as const;
  }
  const source = emit(ir);
  const seal = createHash('sha256').update(source).digest('hex');
  return { ok: true, source, seal, ir, edges } as const;
}
