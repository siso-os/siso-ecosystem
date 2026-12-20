// agent-kit: the door. Thin glue that installs the 3-tier (global -> client -> slice) agent kit into a repo, keeps it in
// step without clobbering client or slice files, and gates what flows back upstream. The heavy lifting stays with the
// adopted tools (beads, OpenSpec, optional git-ai; entire & claude-mem forbidden); this package declares, verifies, routes.
// The living kit, built to be improved by the agents that use it: reason-check gates a first-principles card, evolve logs every kit
// edit with its reasoning in a hash chain, store keeps one store per owner, spawn births an agent home. release packs an installable
// kit (CLI, its packages, skills/) at <dest>/<ref>; release-check re-hashes one. Exit 0 green, 1 refused, 2 usage.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseStrictJson } from '../contract/contract.api.ts';
import { formatReport } from '../rewrite-gates/index.ts';
import type { GateReport } from '../rewrite-gates/index.ts';
import { evolveKit, verifyEvolution } from './evolve.ts';
import { checkHarvestBundle } from './flywheel.ts';
import { auditStore, getSlot, initOwner, putSlot, SLOTS } from './owner-store.ts';
import { checkReasonCard } from './reason.ts';
import { assertCrossVendor, verifyEvalReceipt } from './receipt.ts';
import { checkRelease, cleanHeadRef, packRelease } from './release.ts';
import { runRouteCheck } from './route-check.ts';
import { spawnAgent, spawnFromTemplate, upgradeAgent } from './spawn.ts';
import { diffAgentKit, doctorAgentKit, rollbackAgentKit, syncAgentKit } from './sync.ts';
import type { AgentKitPlan, SyncOptions } from './sync.ts';
import { ADAPTER_IDS, HARNESS_TARGETS, isOneOf, KIT_LAYERS, REPO_VISIBILITIES } from './types.ts';
import type { Io } from './types.ts';

export { ADAPTERS, adapterById, nodeExec, probeAdapters, validateAdapterDeclarations, validateAdapterPolicy } from './adapters.ts';
export type { AdapterProbe, ExecPort, ExecResult } from './adapters.ts';
export { checkHarvestBundle, HARVEST_KINDS, type HarvestKind, type HarvestOptions } from './flywheel.ts';
export { ROUTE_CLASSES, runRouteCheck, skillEvalProblem, type RouteCheckOptions, type RouteClass } from './route-check.ts';
export { diffAgentKit, doctorAgentKit, isManagedPath, isPortableRel, parseLock, renderLock, rollbackAgentKit, syncAgentKit } from './sync.ts';
export type { AgentKitPlan, Conflict, ConflictReason, DoctorOptions, RollbackResult, SyncOptions, SyncResult } from './sync.ts';
export { AGENT_ID, BOOT_MAX_BYTES, bootProblem, EVOLUTION_LOG, EVOLUTION_SCHEMA, evolveKit, SKILL_MAX_LINES, verifyEvolution } from './evolve.ts';
export { FROZEN_SELF_PATHS, INDEX_DESC_MAX_BYTES, indexBudgetProblem, safetyProblem, selfFenceProblem } from './evolve.ts';
export type { EvolveInput, EvolveResult } from './evolve.ts';
export { auditStore, getSlot, initOwner, OWNER_STORE_SCHEMA, putSlot, SLOT_FIELDS, slotProblems, SLOTS, type Slot, type SlotDoc } from './owner-store.ts';
export { AXIOM_IDS, AXIOMS, checkReasonCard, plainProblem, type AxiomId } from './reason.ts';
export { assertCrossVendor, computeSkillSha256, EVAL_RECEIPT_SCHEMA, isVerifiedEvalReceipt } from './receipt.ts';
export { legacyEvalProblems, vendorFamily, verifyEvalReceipt } from './receipt.ts';
export type { Arm, EvalReceipt, EvalTrial, JudgeVerdict, ReceiptCode, ReceiptProblem, VerifyReceiptOptions } from './receipt.ts';
export { kitRef, readSpawnRecord, SPAWN_RECORD, SPAWN_RECORD_SCHEMA, SPAWN_SCHEMA } from './spawn.ts';
export { spawnAgent, spawnFromTemplate, templatesAt, TEMPLATES_DIR, upgradeAgent } from './spawn.ts';
export type { SpawnOptions, SpawnRecord, SpawnResult, UpgradeFile, UpgradeResult, UpgradeStatus } from './spawn.ts';
export { checkRelease, cleanHeadRef, importClosure, packRelease, RELEASE_MANIFEST, RELEASE_SCHEMA, type ReleaseResult } from './release.ts';
export * from './types.ts';

const IMPROVE = 'Built to be improved by the agents that use it: when a kit file or template falls short, fix it at the source or leave a kit: note.';
const LIVING = ['reason-check', 'evolve', 'evolve-verify', 'store', 'spawn', 'receipt-check', 'vendor-check'] as const;
const COMMANDS = ['sync', 'diff', 'rollback', 'doctor', 'route-check', 'harvest-check', 'release', 'release-check', ...LIVING] as const;
const KIT_ROOT = resolve(import.meta.dirname, '../..');
const USAGE = [
  'usage: siso-agent-kit.ts <sync|diff> <target> --source <dir> --kit-version <v> [--targets claude,codex,antigravity,t3]',
  '         [--client-source <dir> --client-prefix <slug>]',
  '         [--layers global,client,slice] [--visibility private|public-mit] [--adapters beads,openspec,...] [--protect-missing] [--force] [--json]',
  '       siso-agent-kit.ts rollback <target> [--force] [--json]',
  '       siso-agent-kit.ts doctor <target> --upstream <v> [--max-minor-behind n] [--json]',
  '       siso-agent-kit.ts route-check <repo> [--max-scratch-days n] [--now-ms n] [--global-skill-roots r,...] [--json]',
  '       siso-agent-kit.ts harvest-check <bundle> [--denylist-sha h,...] [--json]',
  '       siso-agent-kit.ts reason-check <card.json> | --stdin',
  '       siso-agent-kit.ts evolve --dir <kit> --who <id> --target <rel> --why <s> --evidence <s> --falsifier <s> --rollback <s>',
  '       siso-agent-kit.ts evolve-verify --dir <kit> [--json]',
  `       siso-agent-kit.ts store <init|put|get|list|audit> --root <dir> --owner <id> [--slot ${SLOTS.join('|')}] [--file f | --stdin]`,
  '       siso-agent-kit.ts spawn <agent.json> | <dir> --template <kind> [--templates <dir>] [--dry-run] [--json]',
  '       siso-agent-kit.ts spawn <agent.json> --upgrade [--from <ref>] [--templates <dir>] [--dry-run] [--json]',
  '       siso-agent-kit.ts receipt-check <receipt.json> --skill <SKILL.md> [--strict] [--json]',
  '       siso-agent-kit.ts vendor-check --author <v> --judge <v> [--json]',
  '       siso-agent-kit.ts release <releases-dir> [--ref <sha>] [--json]     (default ref: this clean checkout\'s HEAD)',
  '       siso-agent-kit.ts release-check <release-dir>',
  IMPROVE,
].join('\n');

const defaultIo: Io = { out: (s) => { process.stdout.write(s); }, err: (s) => { process.stderr.write(s); } };
class UsageError extends Error {}
const csv = (v: string | undefined): string[] | undefined => (v === undefined ? undefined : v.split(',').map((s) => s.trim()).filter((s) => s !== ''));

function listFlag<T extends string>(all: readonly T[], v: string | undefined, flag: string): T[] | undefined {
  const bad = csv(v)?.find((x) => !isOneOf(all, x));
  if (bad !== undefined) throw new UsageError(`--${flag}: "${bad}" is not one of ${all.join(', ')}`);
  return csv(v)?.filter((x): x is T => isOneOf(all, x));
}
function intFlag(v: string | undefined, flag: string): number | undefined {
  if (v !== undefined && !/^\d+$/.test(v)) throw new UsageError(`--${flag} must be a non-negative integer`);
  return v === undefined ? undefined : Number(v);
}

function formatPlan(plan: AgentKitPlan, verb: string): string {
  const lines = [`${plan.ok ? 'OK' : 'REFUSED'} ${verb} ${plan.previousVersion ?? '(none)'} -> ${plan.kitVersion}`];
  const block = (label: string, xs: readonly string[]): void => { lines.push(`  ${label}: ${xs.length}`, ...xs.map((x) => `    ${x}`)); };
  block('added', plan.added);
  block('updated', plan.updated);
  lines.push(`  unchanged: ${plan.unchanged.length}`);
  block('removed', plan.removed);
  block('localConflict', plan.localConflict.map((c) => `${c.path} (${c.reason})`));
  lines.push(`  preservedClientFiles: ${plan.preservedClientFiles.length}`);
  for (const e of plan.errors) lines.push(`  ERROR ${e}`);
  return `${lines.join('\n')}\n`;
}

const emitReport = (io: Io, r: GateReport, json: boolean): number => {
  io.out(`${json ? JSON.stringify(r, null, 2) : formatReport(r)}\n`); return r.ok ? 0 : 1;
};

const parse = (argv: readonly string[]) => parseArgs({
  args: [...argv], allowPositionals: true, strict: true,
  options: {
    'client-source': { type: 'string' }, 'client-prefix': { type: 'string' },
    source: { type: 'string', multiple: true }, 'kit-version': { type: 'string' }, targets: { type: 'string' }, layers: { type: 'string' },
    visibility: { type: 'string' }, adapters: { type: 'string' }, templates: { type: 'string' }, template: { type: 'string' },
    'dry-run': { type: 'boolean', default: false }, force: { type: 'boolean', default: false }, 'protect-missing': { type: 'boolean', default: false },
    json: { type: 'boolean', default: false }, upstream: { type: 'string' }, 'max-minor-behind': { type: 'string' }, 'max-scratch-days': { type: 'string' },
    'now-ms': { type: 'string' }, 'global-skill-roots': { type: 'string' }, 'denylist-sha': { type: 'string' }, stdin: { type: 'boolean', default: false },
    file: { type: 'string' }, dir: { type: 'string' }, who: { type: 'string' }, target: { type: 'string' }, why: { type: 'string' },
    evidence: { type: 'string' }, falsifier: { type: 'string' }, rollback: { type: 'string' }, root: { type: 'string' }, owner: { type: 'string' },
    slot: { type: 'string' }, ref: { type: 'string' }, upgrade: { type: 'boolean', default: false }, from: { type: 'string' },
    receipt: { type: 'string' }, 'require-receipt': { type: 'boolean', default: false }, strict: { type: 'boolean', default: false },
    skill: { type: 'string' }, author: { type: 'string' }, judge: { type: 'string' },
  },
});
type Flags = ReturnType<typeof parse>['values'];

const need = (v: string | undefined, flag: string): string => { if (v === undefined) throw new UsageError(`needs --${flag}`); return v; };
const verdict = (io: Io, what: string, errors: readonly string[]): number => {
  io.out(errors.length === 0 ? `OK ${what}\n` : `REFUSED ${what}\n${errors.map((e) => `  ${e}\n`).join('')}`);
  return errors.length === 0 ? 0 : 1;
};
function readJson(file: string | undefined, stdin: boolean): unknown {
  if (file === undefined && !stdin) throw new UsageError('needs a JSON file or --stdin');
  const p = parseStrictJson(readFileSync(stdin ? 0 : need(file, 'file'), 'utf8'));
  if (!p.ok) throw new Error(`not strict JSON: ${p.error}`);
  return p.value;
}

/** reason-check, evolve, evolve-verify, store and spawn: the living kit's doors. */
function living(cmd: (typeof LIVING)[number], arg: string | undefined, v: Flags, io: Io): number {
  if (cmd === 'reason-check') return verdict(io, 'reason card', checkReasonCard(readJson(arg, v.stdin)));
  if (cmd === 'vendor-check') {
    const xv = assertCrossVendor(need(v.author, 'author'), need(v.judge, 'judge'));
    if (v.json) { io.out(`${JSON.stringify(xv, null, 2)}\n`); return xv.ok ? 0 : 1; }
    return verdict(io, `vendor-check (${xv.authorFamily} vs ${xv.judgeFamily})`, xv.error === null ? [] : [xv.error]);
  }
  if (cmd === 'receipt-check') {
    const raw = readJson(arg, v.stdin), bytes = readFileSync(need(v.skill, 'skill'));
    const probs = verifyEvalReceipt(raw, bytes, { requireBestOfN: v.strict });
    if (v.json) { io.out(`${JSON.stringify({ ok: probs.length === 0, problems: probs }, null, 2)}\n`); return probs.length === 0 ? 0 : 1; }
    return verdict(io, 'eval receipt', probs.map((p) => `${p.code}: ${p.detail}`));
  }
  if (cmd === 'spawn' && v.template !== undefined) {
    const dir = arg ?? need(v.dir, 'dir');
    const r = spawnFromTemplate(dir, v.template, {}, { dryRun: v['dry-run'], ...(v.templates === undefined ? {} : { templates: v.templates }) });
    io.out(v.json ? `${JSON.stringify(r, null, 2)}\n` : r.written.map((f) => `  ${v['dry-run'] ? 'would write' : '+'} ${f}\n`).join(''));
    return v.json ? (r.ok ? 0 : 1) : verdict(io, `spawn --template ${v.template}: ${r.written.length} new, ${r.kept.length} kept. ${IMPROVE}`, r.errors);
  }
  if (cmd === 'spawn' && v.upgrade) {
    const r = upgradeAgent(readJson(arg, v.stdin), { dryRun: v['dry-run'], ...(v.templates === undefined ? {} : { templates: v.templates }),
      ...(v.from === undefined ? {} : { from: v.from }) });
    const n = (s: string): number => r.files.filter((f) => f.status === s).length;
    io.out(v.json ? `${JSON.stringify(r, null, 2)}\n` : r.files.map((f) => `  ${f.status.padEnd(8)} ${f.path}\n`).join(''));
    const what = `spawn --upgrade${v['dry-run'] ? ' (dry run)' : ''}: `
      + `${n('upgrade')} upgraded, ${n('improved')} kept as improved, ${n('write')} written, ${n('current')} current`;
    return v.json ? (r.ok ? 0 : 1) : verdict(io, what, r.errors);
  }
  if (cmd === 'spawn') {
    const r = spawnAgent(readJson(arg, v.stdin), { dryRun: v['dry-run'], ...(v.templates === undefined ? {} : { templates: v.templates }) });
    io.out(v.json ? `${JSON.stringify(r, null, 2)}\n` : r.written.map((f) => `  ${v['dry-run'] ? 'would write' : '+'} ${f}\n`).join(''));
    return v.json ? (r.ok ? 0 : 1) : verdict(io, `spawn: ${r.written.length} new, ${r.kept.length} kept. ${IMPROVE}`, r.errors);
  }
  if (cmd === 'evolve-verify') return emitReport(io, verifyEvolution(need(v.dir, 'dir')), v.json);
  if (cmd === 'evolve') {
    const evalReceipt = v.receipt === undefined ? undefined : readJson(v.receipt, false);
    const r = evolveKit(need(v.dir, 'dir'), { who: need(v.who, 'who'), target: need(v.target, 'target'), why: need(v.why, 'why'),
      evidence: need(v.evidence, 'evidence'), falsifier: need(v.falsifier, 'falsifier'), rollback: need(v.rollback, 'rollback'),
      ...(evalReceipt === undefined ? {} : { evalReceipt }), ...(v['require-receipt'] ? { requireReceipt: true } : {}) });
    return verdict(io, r.hash === null ? 'evolve' : `evolve ${r.hash}`, r.errors);
  }
  const root = need(v.root, 'root');
  if (arg === 'audit') return emitReport(io, auditStore(root, v.owner), v.json);
  const owner = need(v.owner, 'owner');
  if (arg === 'init') return verdict(io, `store ${owner}: created ${initOwner(root, owner).join(', ') || 'nothing'}`, []);
  if (arg === 'list') {
    const rows = SLOTS.map((s) => [s, getSlot(root, owner, s)] as const);
    for (const [s, r] of rows) if ('doc' in r) io.out(`${s}\t${r.doc.items.length} item(s)\n`);
    return verdict(io, `store list ${owner}`, rows.flatMap(([s, r]) => ('errors' in r ? [`${s}: ${r.errors.join('; ')}`] : [])));
  }
  const slot = v.slot;
  if (!isOneOf(SLOTS, slot)) throw new UsageError(`--slot must be one of ${SLOTS.join(', ')}`);
  if (arg === 'put') return verdict(io, `store put ${owner}/${slot}`, putSlot(root, owner, slot, readJson(v.file, v.stdin)));
  if (arg !== 'get') throw new UsageError('store takes init, put, get, list or audit');
  const r = getSlot(root, owner, slot);
  if ('doc' in r) io.out(`${JSON.stringify(r.doc, null, 2)}\n`);
  return 'doc' in r ? 0 : verdict(io, `store get ${owner}/${slot}`, r.errors);
}

function run(argv: readonly string[], io: Io): number {
  const { values, positionals } = parse(argv);
  const [cmd, dir, ...rest] = positionals;
  if (!isOneOf(COMMANDS, cmd)) throw new UsageError(cmd === undefined ? 'missing command' : `unknown command "${cmd}"`);
  if (values['protect-missing'] && cmd !== 'sync' && cmd !== 'diff') throw new UsageError('--protect-missing applies only to sync and diff');
  if ((values.upgrade || values.from !== undefined) && cmd !== 'spawn') throw new UsageError('--upgrade and --from apply only to spawn');
  if (values.from !== undefined && !values.upgrade) throw new UsageError('--from needs --upgrade');
  if (rest.length > 0) throw new UsageError(`${cmd} takes at most one positional`);
  if (isOneOf(LIVING, cmd)) return living(cmd, dir, values, io);
  if (dir === undefined) throw new UsageError(`${cmd} takes exactly one directory`);
  const json = values.json;
  if (cmd === 'sync' || cmd === 'diff') {
    const sources = values.source ?? [];
    if (sources.length === 0 || values['kit-version'] === undefined) throw new UsageError(`${cmd} needs --source and --kit-version`);
    const visibility = values.visibility;
    if (visibility !== undefined && !isOneOf(REPO_VISIBILITIES, visibility)) throw new UsageError('--visibility must be private or public-mit');
    const adapters = listFlag(ADAPTER_IDS, values.adapters, 'adapters');
    const [firstSource, ...extraSources] = sources;
    const opts: SyncOptions = {
      targetDir: dir, globalSourceDir: firstSource ?? '', ...(extraSources.length > 0 ? { extraSourceDirs: extraSources } : {}),
      ...(values['client-source'] === undefined ? {} : { clientSourceDir: values['client-source'] }),
      ...(values['client-prefix'] === undefined ? {} : { clientPrefix: values['client-prefix'] }),
      kitVersion: values['kit-version'], force: values.force, protectMissing: values['protect-missing'],
      layers: listFlag(KIT_LAYERS, values.layers, 'layers') ?? [...KIT_LAYERS],
      harnessTargets: listFlag(HARNESS_TARGETS, values.targets, 'targets') ?? [...HARNESS_TARGETS],
      ...(visibility === undefined ? {} : { repoVisibility: visibility }), ...(adapters === undefined ? {} : { enabledAdapters: adapters }),
    };
    const plan = cmd === 'sync' ? syncAgentKit(opts) : diffAgentKit(opts);
    io.out(json ? `${JSON.stringify(plan, null, 2)}\n` : formatPlan(plan, cmd));
    return plan.ok ? 0 : 1;
  }
  if (cmd === 'release') {
    const head = values.ref === undefined ? cleanHeadRef(KIT_ROOT) : { ref: values.ref };
    if ('error' in head) return verdict(io, 'release', [head.error]);
    const r = packRelease(KIT_ROOT, dir, head.ref);
    io.out(json ? `${JSON.stringify(r, null, 2)}\n` : '');
    return json ? (r.ok ? 0 : 1)
      : verdict(io, `release ${r.ref} (${r.kitVersion ?? '?'}): ${r.files} files, ${r.packages.length} packages, ${r.skills.length} skills`
        + ` -> ${r.dir ?? '-'}`, r.errors);
  }
  if (cmd === 'release-check') return verdict(io, `release-check ${dir}`, checkRelease(dir));
  if (cmd === 'rollback') {
    const r = rollbackAgentKit(dir, { force: values.force });
    io.out(json ? `${JSON.stringify(r, null, 2)}\n`
      : `${r.ok ? `OK rolled back to ${r.restoredVersion ?? '(pre-kit)'}: ${r.restored.length} restored, ${r.deleted.length} removed` : 'REFUSED rollback'}\n${
        r.errors.map((e) => `  ERROR ${e}\n`).join('')}`);
    return r.ok ? 0 : 1;
  }
  if (cmd === 'doctor') {
    if (values.upstream === undefined) throw new UsageError('doctor needs --upstream <version>');
    const max = intFlag(values['max-minor-behind'], 'max-minor-behind');
    return emitReport(io, doctorAgentKit(dir, values.upstream, max === undefined ? {} : { maxMinorBehind: max }), json);
  }
  if (cmd === 'route-check') {
    const days = intFlag(values['max-scratch-days'], 'max-scratch-days');
    const roots = csv(values['global-skill-roots']);
    const r = runRouteCheck(dir, {
      nowMs: intFlag(values['now-ms'], 'now-ms') ?? Date.now(),
      ...(days === undefined ? {} : { maxScratchDays: days }),
      ...(roots === undefined ? {} : { globalSkillRoots: roots }),
    });
    return emitReport(io, r, json);
  }
  const deny = csv(values['denylist-sha']);
  if (deny?.some((h) => !/^[0-9a-f]{64}$/.test(h)) === true) throw new UsageError('--denylist-sha takes lowercase sha256 hex digests');
  return emitReport(io, checkHarvestBundle(dir, {
    ...(deny === undefined ? {} : { extraDenylist: deny }), ...(values.strict ? { strictReceipt: true } : {}),
  }), json);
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
