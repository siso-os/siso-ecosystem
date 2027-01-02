#!/usr/bin/env node
// siso-vault: the cold reasoning vault (FABLE-2 §4). Append-only; never read at boot; pulled only by key.
//   append    --vault DIR --attempt FILE [--zstd]     attempt row -> attempts.jsonl, transcript -> extracts/YYYY/MM/DD/<key>-<n>.jsonl[.zst]
//   tombstone --vault DIR --key K --item I --approach T --why T [--cmd C --exit N] [--kind TYPE] [--ts ISO]
//   why       <key|item|path> --vault DIR             <= 40 lines of rows and pointers
//   distill   --vault DIR [--min 2]                   typed JSON rows for causes seen >= min times; never markdown
// Walls: the secret scan runs fail-closed over every byte that would be written (a hit writes nothing, exit 1, and is an
// R0 for the runner); tool outputs are replaced by { sha256, len } before anything is written. Exit 0 ok, 1 blocked, 2 usage.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { parseJson, readJsonFile, textOf } from '../../../contract/contract.api.ts';
import { arr, isObj, sha256 } from '../lib/util.ts';
import type { Json } from '../lib/util.ts';

export const DISTILL_TYPES = ['add-lint', 'tighten-type', 'add-assumption', 'add-source', 'add-candidate'] as const;
const SECRETS: readonly [string, RegExp][] = [
  ['aws-key', /\bAKIA[0-9A-Z]{16}\b/], ['github-token', /\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{22,}/],
  ['api-key', /\bsk-[A-Za-z0-9_-]{20,}/], ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/], ['google-key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/], ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['assigned-secret', /(?:api[_-]?key|secret|token|passw(?:or)?d)["']?\s*[:=]\s*["']?[A-Za-z0-9_\-/+=]{16,}/i],
];
/** Names of the secret patterns found; the matched text itself is never returned or printed. */
export const scan = (text: string): string[] => SECRETS.filter(([, rx]) => rx.test(text)).map(([name]) => name);

export class Blocked extends Error {}
const readLines = (file: string): Json[] => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => parseJson(l)).filter(isObj)
  : []);
const writeChecked = (text: string): void => {
  const hits = scan(text);
  if (hits.length) throw new Blocked(`secret scan hit (${hits.join(', ')}): nothing written`);
};

/** Strips tool outputs, scans, writes the extract, the attempt row and the indexes. Returns the extract path. */
export function append(vault: string, attempt: Json, zstd = false): string {
  const key = textOf(attempt['key']);
  if (!/^[0-9a-f]{8,64}$/.test(key) || typeof attempt['item'] !== 'string') throw new TypeError('attempt needs a hex key and an item');
  const ts = typeof attempt['ts'] === 'string' ? attempt['ts'] : new Date().toISOString();
  const lines = arr(attempt['transcript']).filter(isObj).map((t) => {
    const { output, ...kept } = t;
    if (output === undefined) return JSON.stringify(kept);
    const text = typeof output === 'string' ? output : JSON.stringify(output);
    return JSON.stringify({ ...kept, output: { sha256: sha256(text), len: Buffer.byteLength(text) } });
  });
  const { transcript: _drop, ...row } = attempt;
  const dir = join('extracts', ...ts.slice(0, 10).split('-'));
  let n = 0;
  const name = (i: number): string => join(dir, `${key}-${i}.jsonl${zstd ? '.zst' : ''}`);
  while (existsSync(join(vault, name(n)))) n++;
  const extract = name(n).split('\\').join('/');
  const body = lines.join('\n') + (lines.length ? '\n' : '');
  const rowLine = `${JSON.stringify({ ...row, ts, extract })}\n`;
  const paths = arr(attempt['paths']).map(String);
  writeChecked(body + rowLine + paths.join('\n'));
  mkdirSync(join(vault, dir), { recursive: true });
  mkdirSync(join(vault, 'index'), { recursive: true });
  writeFileSync(join(vault, extract), zstd ? zstdCompressSync(Buffer.from(body)) : body);
  appendFileSync(join(vault, 'attempts.jsonl'), rowLine);
  appendFileSync(join(vault, 'index/by-item.jsonl'), `${JSON.stringify({ item: row['item'], key, extract, lines: [1, lines.length] })}\n`);
  for (const p of paths) appendFileSync(join(vault, 'index/by-path.jsonl'), `${JSON.stringify({ path: p, key, item: row['item'], extract })}\n`);
  return extract;
}

export function tombstone(vault: string, t: { key: string; item: string; approach: string; why: string; cmd?: string; exit?: number; kind?: string;
  ts?: string }): void {
  if (!t.key || !t.item || !t.approach || !t.why) throw new TypeError('tombstone needs key, item, approach and why');
  if (t.approach.length > 200 || t.why.length > 200) throw new TypeError('approach and why are <= 200 characters each');
  if (t.kind !== undefined && !DISTILL_TYPES.some((k) => k === t.kind)) throw new TypeError(`kind is one of ${DISTILL_TYPES.join(', ')}`);
  const line = `${JSON.stringify({ key: t.key, item: t.item, approach: t.approach, why: t.why, evidence: { cmd: t.cmd ?? null, exit: t.exit ?? null },
    kind: t.kind ?? null, ts: t.ts ?? new Date().toISOString() })}\n`;
  writeChecked(line);
  mkdirSync(vault, { recursive: true });
  appendFileSync(join(vault, 'tombstones.jsonl'), line);
}

/** At most 40 lines: every row matching a key, item or path, newest first, with pointers into extracts. */
export function why(vault: string, q: string): string[] {
  const hit = (r: Json): boolean => r['key'] === q || r['item'] === q || (q.length >= 8 && textOf(r['key']).startsWith(q));
  const keysForPath = new Set(readLines(join(vault, 'index/by-path.jsonl')).filter((r) => String(r['path']).startsWith(q)).map((r) => r['key']));
  const out = [
    ...readLines(join(vault, 'tombstones.jsonl')).filter((r) => hit(r) || keysForPath.has(r['key']))
      .map((r) => [String(r['ts']), `tombstone ${String(r['item'])}: tried "${String(r['approach'])}"; dead because "${String(r['why'])}"`]),
    ...readLines(join(vault, 'attempts.jsonl')).filter((r) => hit(r) || keysForPath.has(r['key']))
      .map((r) => [textOf(r['ts']), `attempt ${textOf(r['item'])} ${textOf(r['verdict'])}: ${textOf(r['reason'])} -> ${textOf(r['extract'])}`]),
  ].toSorted((a, b) => (String(b[0]) < String(a[0]) ? -1 : 1)).map(([ts, s]) => `${String(ts).slice(0, 10)} ${String(s)}`.slice(0, 240));
  return out.length > 40 ? [...out.slice(0, 39), `... ${out.length - 39} more; ask by key`] : out;
}

/** Causes seen >= min times become typed router rows (FABLE-2 §4): one-offs stay in the vault. */
export function distill(vault: string, min = 2): { schema: 'siso.vault-distill/1'; rows: Json[] } {
  const norm = (s: unknown): string => textOf(s).toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
  const groups = new Map<string, Json[]>();
  const rows = [...readLines(join(vault, 'tombstones.jsonl')).map((t) => Object.assign({}, t, { cause: norm(t['why']) })),
    ...readLines(join(vault, 'attempts.jsonl')).filter((a) => a['verdict'] === 'rejected').map((a) => Object.assign({}, a, { cause: norm(a['reason']) }))];
  for (const r of rows) if (r.cause) groups.set(r.cause, [...(groups.get(r.cause) ?? []), r]);
  const out: Json[] = [];
  for (const [cause, g] of [...groups].toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    if (g.length < min) continue;
    const type = textOf(g.find((r) => typeof r['kind'] === 'string')?.['kind'], 'add-assumption');
    const id = `D-${sha256(cause).slice(0, 8)}`;
    const proposal = type === 'add-lint' ? { rule: id, message: cause, fixture: null, incident: g[0]?.['key'] ?? null }
      : type === 'tighten-type' ? { target: [...new Set(g.map((r) => r['item']))], why: cause }
      : type === 'add-assumption' ? { id, statement: cause, status: 'UNMEASURED', dependents: [], falsifierCmd: null } : { ref: cause };
    out.push({ type, id, cause, count: g.length, distilledFrom: [...new Set(g.map((r) => String(r['key'])))].toSorted(), proposal });
  }
  return { schema: 'siso.vault-distill/1', rows: out };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const usage = (m: string): never => { console.error(`siso-vault: ${m}\nusage: siso-vault.ts append|tombstone|why|distill --vault DIR ...`); process.exit(2);
    };
  try {
    const { values: v, positionals: [cmd, q] } = parseArgs({ allowPositionals: true, options: { vault: { type: 'string' }, attempt: { type: 'string' },
      zstd: { type: 'boolean' }, key: { type: 'string' }, item: { type: 'string' }, approach: { type: 'string' }, why: { type: 'string' },
        cmd: { type: 'string' },
      exit: { type: 'string' }, kind: { type: 'string' }, ts: { type: 'string' }, min: { type: 'string', default: '2' } } });
    const vault = v.vault ?? usage('--vault required');
    if (cmd === 'append') {
      const a = readJsonFile(v.attempt ?? usage('--attempt required'));
      console.log(append(vault, isObj(a) ? a : usage('attempt must be an object'), v.zstd === true));
    } else if (cmd === 'tombstone') {
      tombstone(vault, { key: v.key ?? '', item: v.item ?? '', approach: v.approach ?? '', why: v.why ?? '', ...(v.cmd ? { cmd: v.cmd } : {}),
        ...(v.exit ? { exit: Number(v.exit) } : {}), ...(v.kind ? { kind: v.kind } : {}), ...(v.ts ? { ts: v.ts } : {}) });
    } else if (cmd === 'why') console.log(why(vault, q ?? usage('why needs a key, item or path')).join('\n'));
    else if (cmd === 'distill') console.log(JSON.stringify(distill(vault, Number(v.min)), null, 2));
    else usage(`unknown command ${String(cmd)}`);
  } catch (e) {
    if (e instanceof Blocked) { console.error(`siso-vault: BLOCKED ${e.message}`); process.exit(1); }
    usage(e instanceof Error ? e.message : String(e));
  }
}
