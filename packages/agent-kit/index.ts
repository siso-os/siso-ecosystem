// agent-kit: homes for agents. spawn births one home from a template, store keeps one private store per owner, reason-check holds a
// decision card to five questions, and release packs this CLI with its packages and skills/ at <dest>/<ref> for machines without a
// checkout. Skills reach a repo through siso-kit (packages/kit/skills.ts), never as copies. Exit 0 green, 1 refused, 2 usage.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseStrictJson } from '../contract/contract.api.ts';
import { formatReport } from '../rewrite-gates/index.ts';
import { auditStore, getSlot, initOwner, putSlot, SLOTS } from './owner-store.ts';
import { checkReasonCard } from './reason.ts';
import { checkRelease, cleanHeadRef, packRelease } from './release.ts';
import { isOneOf, spawnAgent, upgradeAgent } from './spawn.ts';

export { auditStore, getSlot, initOwner, OWNER_STORE_SCHEMA, putSlot, SLOTS } from './owner-store.ts';
export { checkReasonCard } from './reason.ts';
export { checkToolCatalog } from './tool-catalog-lint.ts';
export type { ToolCatalog, ToolCatalogFinding, ToolCatalogOptions, ToolDef } from './tool-catalog-lint.ts';
export { checkHandoff } from './handoff-check.ts';
export type { HandoffFinding, HandoffPacket } from './handoff-check.ts';
export { checkRelease, cleanHeadRef, importClosure, packRelease, RELEASE_MANIFEST, RELEASE_SCHEMA } from './release.ts';
export {
  BOOT_MAX_BYTES, readSpawnRecord, SPAWN_RECORD, SPAWN_RECORD_SCHEMA, SPAWN_SCHEMA, spawnAgent, TEMPLATES_DIR, templatesAt, upgradeAgent,
} from './spawn.ts';

export interface Io { readonly out: (s: string) => void; readonly err: (s: string) => void }
const KIT_ROOT = resolve(import.meta.dirname, '../..');
const COMMANDS = ['spawn', 'store', 'reason-check', 'release', 'release-check'] as const;
const USAGE = [
  'usage: siso-agent-kit.ts spawn <agent.json> | --stdin [--templates <dir>] [--dry-run] [--json]',
  '       siso-agent-kit.ts spawn <agent.json> --upgrade [--from <ref>] [--templates <dir>] [--dry-run] [--json]',
  `       siso-agent-kit.ts store <init|put|get|list|audit> --root <dir> --owner <id> [--slot ${SLOTS.join('|')}] [--file f | --stdin]`,
  '       siso-agent-kit.ts reason-check <card.json> | --stdin',
  '       siso-agent-kit.ts release <releases-dir> [--ref <sha>] [--json]     (default ref: this clean checkout\'s HEAD)',
  '       siso-agent-kit.ts release-check <release-dir>',
].join('\n');

class UsageError extends Error {}
const defaultIo: Io = { out: (s) => { process.stdout.write(s); }, err: (s) => { process.stderr.write(s); } };
const parse = (argv: readonly string[]) => parseArgs({
  args: [...argv], allowPositionals: true, strict: true,
  options: {
    templates: { type: 'string' }, 'dry-run': { type: 'boolean', default: false }, upgrade: { type: 'boolean', default: false }, from: { type: 'string' },
    root: { type: 'string' }, owner: { type: 'string' }, slot: { type: 'string' }, file: { type: 'string' }, stdin: { type: 'boolean', default: false },
    ref: { type: 'string' }, json: { type: 'boolean', default: false },
  },
});
type Flags = ReturnType<typeof parse>['values'];

const need = (v: string | undefined, flag: string): string => { if (v === undefined) throw new UsageError(`needs --${flag}`); return v; };
const verdict = (io: Io, what: string, errors: readonly string[]): number => {
  io.out(errors.length === 0 ? `OK ${what}\n` : `REFUSED ${what}\n${errors.map((e) => `  ${e}\n`).join('')}`);
  return errors.length === 0 ? 0 : 1;
};
/** The whole result as JSON, or a verdict line. */
const result = (io: Io, json: boolean, r: { readonly ok: boolean; readonly errors: readonly string[] }, what: string): number => {
  if (!json) return verdict(io, what, r.errors);
  io.out(`${JSON.stringify(r, null, 2)}\n`);
  return r.ok ? 0 : 1;
};
function readJson(file: string | undefined, stdin: boolean): unknown {
  if (file === undefined && !stdin) throw new UsageError('needs a JSON file or --stdin');
  const p = parseStrictJson(readFileSync(stdin ? 0 : need(file, 'file'), 'utf8'));
  if (!p.ok) throw new Error(`not strict JSON: ${p.error}`);
  return p.value;
}

function spawn(file: string | undefined, v: Flags, io: Io): number {
  const opts = { dryRun: v['dry-run'], ...(v.templates === undefined ? {} : { templates: v.templates }) };
  if (v.upgrade) {
    const r = upgradeAgent(readJson(file, v.stdin), { ...opts, ...(v.from === undefined ? {} : { from: v.from }) });
    const n = (s: string): number => r.files.filter((f) => f.status === s).length;
    if (!v.json) io.out(r.files.map((f) => `  ${f.status.padEnd(8)} ${f.path}\n`).join(''));
    return result(io, v.json, r, `spawn --upgrade${v['dry-run'] ? ' (dry run)' : ''}: `
      + `${n('upgrade')} upgraded, ${n('improved')} kept as improved, ${n('write')} written, ${n('current')} current`);
  }
  const r = spawnAgent(readJson(file, v.stdin), opts);
  if (!v.json) io.out(r.written.map((f) => `  ${v['dry-run'] ? 'would write' : '+'} ${f}\n`).join(''));
  return result(io, v.json, r, `spawn: ${r.written.length} new, ${r.kept.length} kept`);
}

function store(action: string | undefined, v: Flags, io: Io): number {
  const root = need(v.root, 'root');
  if (action === 'audit') {
    const r = auditStore(root, v.owner);
    io.out(`${v.json ? JSON.stringify(r, null, 2) : formatReport(r)}\n`);
    return r.ok ? 0 : 1;
  }
  const owner = need(v.owner, 'owner');
  if (action === 'init') return verdict(io, `store ${owner}: created ${initOwner(root, owner).join(', ') || 'nothing'}`, []);
  if (action === 'list') {
    const rows = SLOTS.map((s) => [s, getSlot(root, owner, s)] as const);
    for (const [s, r] of rows) if ('doc' in r) io.out(`${s}\t${r.doc.items.length} item(s)\n`);
    return verdict(io, `store list ${owner}`, rows.flatMap(([s, r]) => ('errors' in r ? [`${s}: ${r.errors.join('; ')}`] : [])));
  }
  const slot = v.slot;
  if (!isOneOf(SLOTS, slot)) throw new UsageError(`--slot must be one of ${SLOTS.join(', ')}`);
  if (action === 'put') return verdict(io, `store put ${owner}/${slot}`, putSlot(root, owner, slot, readJson(v.file, v.stdin)));
  if (action !== 'get') throw new UsageError('store takes init, put, get, list or audit');
  const r = getSlot(root, owner, slot);
  if ('doc' in r) io.out(`${JSON.stringify(r.doc, null, 2)}\n`);
  return 'doc' in r ? 0 : verdict(io, `store get ${owner}/${slot}`, r.errors);
}

function run(argv: readonly string[], io: Io): number {
  const { values: v, positionals: [cmd, arg, ...rest] } = parse(argv);
  if (!isOneOf(COMMANDS, cmd)) throw new UsageError(cmd === undefined ? 'missing command' : `unknown command "${cmd}"`);
  if ((v.upgrade || v.from !== undefined) && cmd !== 'spawn') throw new UsageError('--upgrade and --from apply only to spawn');
  if (v.from !== undefined && !v.upgrade) throw new UsageError('--from needs --upgrade');
  if (rest.length > 0) throw new UsageError(`${cmd} takes at most one positional`);
  if (cmd === 'spawn') return spawn(arg, v, io);
  if (cmd === 'store') return store(arg, v, io);
  if (cmd === 'reason-check') return verdict(io, 'reason card', checkReasonCard(readJson(arg, v.stdin)));
  if (arg === undefined) throw new UsageError(`${cmd} takes exactly one directory`);
  if (cmd === 'release-check') return verdict(io, `release-check ${arg}`, checkRelease(arg));
  const head = v.ref === undefined ? cleanHeadRef(KIT_ROOT) : { ref: v.ref };
  if ('error' in head) return verdict(io, 'release', [head.error]);
  const r = packRelease(KIT_ROOT, arg, head.ref);
  return result(io, v.json, r, `release ${r.ref} (${r.kitVersion ?? '?'}): ${r.files} files, ${r.packages.length} packages, `
    + `${r.skills.length} skills -> ${r.dir ?? '-'}`);
}

/** The CLI. Never throws: usage problems exit 2, everything else is a finding (1) or green (0). */
export function main(argv: readonly string[], io: Io = defaultIo): number {
  try {
    return run(argv, io);
  } catch (error) {
    const usage = error instanceof UsageError || (error instanceof TypeError && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS'));
    io.err(`siso-agent-kit: ${error instanceof Error ? error.message : String(error)}\n${usage ? `${USAGE}\n` : ''}`);
    return usage ? 2 : 1;
  }
}
