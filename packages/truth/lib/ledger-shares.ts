// One mutant ledger from the shares several runners measured (siso-ach-mutate --shard i/n). What a mutant is comes from
// mutants.json; a share only says how its run ended. Shares of another tree or other inputs, a share that is missing or
// there twice, and a mutant with no verdict or two of them are refused: a ledger never gets smaller by losing a file.
import { existsSync, readFileSync } from 'node:fs';
import { err, ok, type Parsed } from '../../contract/index.ts';
import { isRecord, parseJson, parseShard } from '../../contract/contract.api.ts';

const STATUSES = ['KILLED', 'SURVIVED', 'ERROR', 'STALE', 'EQUIVALENT', 'REJECTED'] as const;
export type Status = (typeof STATUSES)[number];
export const SHARE_SCHEMA = 'siso.mutants-ledger-share/1';

type Verdict = { status: Status; reason: string; exit: string | number | null; durationMs?: number; tail?: string };
function verdictOf(row: Record<string, unknown>): Verdict | null {
  const { reason, exit, durationMs, tail } = row, status = STATUSES.find((s) => s === row['status']);
  if (status === undefined || typeof reason !== 'string') return null;
  return {
    status, reason, exit: typeof exit === 'string' || typeof exit === 'number' ? exit : null,
    ...(typeof durationMs === 'number' ? { durationMs } : {}), ...(typeof tail === 'string' ? { tail } : {}),
  };
}

export function mergeShares<M extends { id: string }>(
  files: readonly string[], want: { tree: string; inputs: string; mutants: readonly M[] },
): Parsed<({ m: M } & Verdict)[]> {
  const seen = new Map<number, string>(), verdicts = new Map<string, Verdict>();
  let count = 0;
  for (const f of files) {
    if (!existsSync(f)) return err(`${f} is missing`);
    let doc: unknown;
    try { doc = parseJson(readFileSync(f, 'utf8')); } catch { return err(`${f} is not JSON`); }
    if (!isRecord(doc) || doc['schema'] !== SHARE_SCHEMA || !Array.isArray(doc['mutants'])) return err(`${f} is not a ${SHARE_SCHEMA}`);
    const s = parseShard(String(doc['shard']));
    if (s === null || (count !== 0 && s.count !== count)) return err(`${f} is share ${String(doc['shard'])}, of another split`);
    if (doc['tree'] !== want.tree) return err(`${f} measured tree ${String(doc['tree'])}, not ${want.tree}`);
    if (!isRecord(doc['inputs']) || doc['inputs']['sha256'] !== want.inputs) return err(`${f} measured other mutants, invariants or sources`);
    if (seen.has(s.index)) return err(`share ${s.index}/${s.count} is there twice: ${seen.get(s.index) ?? ''} and ${f}`);
    count = s.count;
    seen.set(s.index, f);
    for (const row of doc['mutants']) {
      const id = isRecord(row) ? row['id'] : null, v = isRecord(row) ? verdictOf(row) : null;
      if (typeof id !== 'string' || v === null) return err(`${f} holds a row that is no verdict`);
      if (verdicts.has(id)) return err(`${id} has two verdicts`);
      verdicts.set(id, v);
    }
  }
  if (count === 0 || seen.size !== count) return err(`${seen.size} of ${count} shares: every one must be there`);
  const out = want.mutants.flatMap((m) => { const v = verdicts.get(m.id); return v ? [{ m, ...v }] : []; });
  const none = want.mutants.filter((m) => !verdicts.has(m.id)).map((m) => m.id);
  if (none.length > 0) return err(`no verdict for ${none.join(', ')}`);
  return verdicts.size === out.length ? ok(out) : err('a share holds a mutant that is not in the list');
}
