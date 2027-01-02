// Real runners for the ratchet: argv arrays straight to spawnSync (shell: false), so a goal can never inject shell.
// The oracle is read through node:test's own summary; the bench must print JSON with a numeric `value`.
import { spawnSync } from 'node:child_process';
import { isRecord, parseStrictJson } from '../../contract/contract.api.ts';

export interface OracleResult {
  readonly ok: boolean;
  readonly tests: number;
  readonly pass: number;
  readonly fail: number;
  /** skipped + todo + cancelled: anything that is not a real pass. */
  readonly skipped: number;
  readonly mutantKills: number | null;
  readonly detail: string;
}

export interface Runners {
  readonly oracle: (argv: readonly string[]) => OracleResult;
  readonly bench: (argv: readonly string[]) => number;
}

const SUMMARY = /^(?:#|ℹ) (tests|pass|fail|cancelled|skipped|todo) (\d+)\s*$/gmu;
const KILLS = /(?:"mutantKills"\s*:\s*|\bK=)(\d+)/;

/** Sums every node:test summary in the output (TAP `# tests 3` or spec `ℹ tests 3`). */
export function parseOracleOutput(status: number | null, out: string): OracleResult {
  const c: Record<string, number> = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  let seen = false;
  for (const m of out.matchAll(SUMMARY)) {
    const key = m[1] ?? '';
    seen = true;
    c[key] = (c[key] ?? 0) + Number(m[2] ?? '0');
  }
  const k = KILLS.exec(out);
  const get = (key: string): number => c[key] ?? 0;
  const skipped = get('skipped') + get('todo') + get('cancelled');
  const ok = status === 0 && seen;
  const detail = !seen ? `exit ${String(status)}, no node:test summary` : `exit ${String(status)}, ${get('pass')}/${get('tests')} passed, ${skipped} skipped`;
  return { ok, tests: get('tests'), pass: get('pass'), fail: get('fail'), skipped, mutantKills: k ? Number(k[1]) : null, detail };
}

/** Reads `{ "value": number }` from the last JSON-looking line of the bench output; NaN when absent. */
export function parseBenchOutput(out: string): number {
  const lines = out.trim().split('\n').toReversed();
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    const result = parseStrictJson(t);
    if (!result.ok || !isRecord(result.value)) return Number.NaN;
    const value = result.value['value'];
    return typeof value === 'number' ? value : Number.NaN;
  }
  return Number.NaN;
}

function run(argv: readonly string[], timeoutMs: number): { status: number | null; out: string } {
  const [cmd, ...args] = argv;
  if (cmd === undefined) return { status: null, out: 'empty argv' };
  const r = spawnSync(cmd, args, { encoding: 'utf8', shell: false, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  return { status: r.error ? null : r.status, out: `${r.stdout ?? ''}\n${r.stderr ?? ''}` };
}

export function defaultRunners(timeoutMs = 600_000): Runners {
  return {
    oracle: (argv) => { const r = run(argv, timeoutMs); return parseOracleOutput(r.status, r.out); },
    bench: (argv) => { const r = run(argv, timeoutMs); return r.status === 0 ? parseBenchOutput(r.out) : Number.NaN; },
  };
}
