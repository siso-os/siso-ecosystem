// route-check: zero silent drops. Every piece of information an agent produces has exactly one home; this gate finds the
// ones left lying in the tree instead of routed there (ROUTE_CLASSES names each home). Ten deterministic file-system checks:
// ANON_TODO (TODO/FIXME/HACK in non-test code with no bead:bd-x or issue:#n ref); UNFOLDED_CAVEAT (caveat marker in prose
// outside .beads/ and openspec/); STALE_SCRATCH and STALE_HANDOFF (older than maxScratchDays, no archive:/bead: marker);
// UNEVALED_GLOBAL_SKILL (global SKILL.md with no resolvable machineGate, no passing blindedEval and, installed global-* only,
// no kit proof: skillSha256 = on-disk bytes = agent-kit.lock pin); RAW_TRANSCRIPT_IN_TREE (a transcript or .entire/);
// MEMORY_STORE_IN_TREE (a claude-mem store); SPEC_CHANGE_NO_PROPOSAL (openspec/changes/<id>/ with no proposal.md);
// BEAD_LEDGER_INVALID (a .beads/issues.jsonl line with no string id); DANGLING_BEAD_REF (a ref the ledger lacks).
// Time is injected (`nowMs`), so the gate replays exactly; file age is the file's mtime.
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { isRecord, parseStrictJson, sha256 } from '../contract/contract.api.ts';
import { DEFAULT_SKIP_DIRS, finding, listFiles, report } from '../rewrite-gates/index.ts';
import type { Finding, GateReport } from '../rewrite-gates/index.ts';
import { isPortableRel, parseLock, refOf } from './sync.ts';
import { EVAL_RECEIPT_SCHEMA, isVerifiedEvalReceipt, legacyEvalProblems } from './receipt.ts';
import { LOCK_FILE } from './types.ts';
import { checkRepoGuards } from '../think/index.ts';

const GATE = 'agent-kit-route-check';
const DAY_MS = 86_400_000;
const hard = (code: string, at: string, message: string): Finding => finding(GATE, code, 'hard', at, message);
const MAX_TEXT_BYTES = 2 * 1024 * 1024;

export interface RouteClass { readonly code: string; readonly artifact: string; readonly routeTo: string }

export const ROUTE_CLASSES: readonly RouteClass[] = [
  { code: 'ANON_TODO', artifact: 'deferred work in code', routeTo: 'beads' },
  { code: 'UNFOLDED_CAVEAT', artifact: 'agent caveat in prose', routeTo: 'beads | openspec' },
  { code: 'STALE_SCRATCH', artifact: 'scratch file', routeTo: 'archive | beads' },
  { code: 'UNEVALED_GLOBAL_SKILL', artifact: 'global skill', routeTo: 'machine gate | blinded eval' },
  { code: 'RAW_TRANSCRIPT_IN_TREE', artifact: 'session transcript', routeTo: 'forbidden (never commit; use git trailers)' },
  { code: 'MEMORY_STORE_IN_TREE', artifact: 'agent memory store', routeTo: 'forbidden (cross-house leak; use per-repo beads/kb)' },
  { code: 'SPEC_CHANGE_NO_PROPOSAL', artifact: 'spec change', routeTo: 'openspec proposal' },
  { code: 'BEAD_LEDGER_INVALID', artifact: 'issue ledger line', routeTo: 'beads' },
  { code: 'DANGLING_BEAD_REF', artifact: 'tracker ref', routeTo: 'beads' },
  { code: 'STALE_HANDOFF', artifact: 'handoff note', routeTo: 'archive | beads' },
];

/** nowMs: the injected clock; maxScratchDays: how long scratch or a handoff may sit unrouted (default 14); globalSkillRoots:
 *  extra repo-relative roots whose `<name>/SKILL.md` count as the global layer (e.g. `skills` in the kit source). */
export interface RouteCheckOptions { readonly nowMs: number; readonly maxScratchDays?: number; readonly globalSkillRoots?: readonly string[] }

const CODE_EXT = /\.(?:[cm]?[jt]sx?|py|go|rs|sh|bash|rb|java|kt|swift)$/;
const PROSE_EXT = /\.(?:md|mdx|txt)$/;
const TEST_PATH = /(?:^|\/)(?:test|tests|__tests__|fixtures)\/|\.(?:test|spec)\.[^/]+$/;
const TODO = /(?:\/\/|#|\/\*|\*|--)\s*(?:TODO|FIXME|HACK)\b/;
const TRACKER_REF = /\bbead:bd-[a-z0-9][a-z0-9._-]*\b|\bissue:#\d+\b/;
const BEAD_REF = /\bbead:(bd-[a-z0-9][a-z0-9._-]*)\b/g;
const CAVEAT = /\b(?:OWED_OUTSIDE_FENCE|LEFT_AS_FUTURE_WORK)\b|\b(?:STILL_OPEN|FOLLOW_UP_UNROUTED|OUTSIDE_MY_FENCE):/;
const ROUTED_MARKER = /\bbead:bd-[a-z0-9][a-z0-9._-]*\b|\barchive:\S+/;
const SCRATCH = /(?:^|\/)scratch\//;
const HANDOFF = /(?:^|\/)[^/]*handoff[^/]*\.md$/i;
const TRANSCRIPT = /(?:^|\/)(?:transcripts?|\.entire)\/|(?:^|\/)[^/]*transcript[^/]*\.(?:jsonl|json|txt|md)$/i;
const MEMORY = /(?:^|\/)\.?claude-mem\/|(?:^|\/)[^/]*claude-mem[^/]*\.(?:db|sqlite3?)$/i;
const INSTALLED_GLOBAL_SKILL = /^\.(?:claude|codex|agents)\/skills\/global-[^/]+\/SKILL\.md$/;
const SKILL_LEAF = /^[^/]+\/SKILL\.md$/;
const LEDGER = '.beads/issues.jsonl';
const SCRIPT_GATE = /\.(?:[cm]?[jt]s|sh|bash|py)$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SKILL_EVAL_SCHEMA = 'siso.skill-eval/1';

const isFenced = (p: string): boolean => p.startsWith('.beads/') || p.startsWith('openspec/');
const isArchived = (p: string): boolean => /(?:^|\/)archive\//.test(p);

function readText(abs: string): string | null {
  if (statSync(abs).size > MAX_TEXT_BYTES) return null;
  const buf = readFileSync(abs);
  return buf.includes(0) ? null : buf.toString('utf8');
}

const regularFile = (abs: string): boolean => existsSync(abs) && !lstatSync(abs).isSymbolicLink() && lstatSync(abs).isFile();

/** The repo's agent-kit.lock pins, only when the lock parses strictly and its ref digest matches its files map; else null. */
function verifiedLockPins(repo: string): Readonly<Record<string, string>> | null {
  const abs = join(repo, LOCK_FILE);
  if (!regularFile(abs)) return null;
  const parsed = parseStrictJson(readFileSync(abs, 'utf8'));
  const r = parsed.ok ? parseLock(parsed.value) : null;
  return r !== null && 'lock' in r && r.lock.ref === refOf(new Map(Object.entries(r.lock.files))) ? r.lock.files : null;
}

/**
 * An installed global skill is kit-verified when its skill.json (schema siso.skill-eval/1) names a portable script
 * gate run upstream, and one skillSha256 equals the on-disk SKILL.md bytes AND the lock's pin for that SKILL.md; the
 * skill.json itself must match its own lock pin. Any missing, forged or stale link fails closed.
 */
function kitVerified(repo: string, skillMd: string, manifest: Readonly<Record<string, unknown>>): boolean {
  if (!INSTALLED_GLOBAL_SKILL.test(skillMd) || manifest['schema'] !== SKILL_EVAL_SCHEMA) return false;
  const { machineGate: gate, skillSha256: bound } = manifest;
  if (typeof gate !== 'string' || !isPortableRel(gate) || !SCRIPT_GATE.test(gate) || typeof bound !== 'string' || !SHA256_HEX.test(bound)) return false;
  const skillAbs = join(repo, skillMd);
  if (!regularFile(skillAbs) || sha256(readFileSync(skillAbs)) !== bound) return false;
  const pins = verifiedLockPins(repo);
  if (pins === null || !Object.hasOwn(pins, skillMd) || pins[skillMd] !== bound) return false;
  const manifestRel = posix.join(posix.dirname(skillMd), 'skill.json');
  return Object.hasOwn(pins, manifestRel) && pins[manifestRel] === sha256(readFileSync(join(repo, manifestRel)));
}

/**
 * A skill counts as eval'd when its skill.json names a gate file that exists, a cross-vendor blinded eval
 * (k >= 2, passRate 1), or (installed global-* skills) a kit-verified upstream gate (see kitVerified).
 */
export function skillEvalProblem(repo: string, skillMd: string): string | null {
  const manifestPath = join(repo, dirname(skillMd), 'skill.json');
  if (!existsSync(manifestPath) || lstatSync(manifestPath).isSymbolicLink()) return 'no skill.json manifest (needs machineGate or blindedEval)';
  const parsed = parseStrictJson(readFileSync(manifestPath, 'utf8'));
  if (!parsed.ok || !isRecord(parsed.value)) return 'skill.json is not a JSON object';
  const gate = parsed.value['machineGate'];
  if (typeof gate === 'string' && isPortableRel(gate) && SCRIPT_GATE.test(gate)) {
    const skillAbs = resolve(repo, skillMd);
    const candidates = [join(repo, dirname(skillMd), gate), join(repo, gate)];
    if (candidates.some((c) => resolve(c) !== skillAbs && existsSync(c) && !lstatSync(c).isSymbolicLink() && statSync(c).isFile())) return null;
  }
  if (kitVerified(repo, skillMd, parsed.value)) return null;
  const ev = parsed.value['blindedEval'];
  if (isRecord(ev) && ev['schema'] === EVAL_RECEIPT_SCHEMA) {
    if (isVerifiedEvalReceipt(ev, readFileSync(join(repo, skillMd)))) return null;
  } else if (isRecord(ev) && legacyEvalProblems(ev, readFileSync(join(repo, skillMd))).length === 0) return null;
  return typeof gate === 'string'
    ? `machineGate "${gate}" does not resolve, no passing cross-vendor blindedEval, and no kit proof (skillSha256 = SKILL.md bytes = ${LOCK_FILE} pin)`
    : 'no resolvable machineGate and no passing cross-vendor blindedEval';
}

function ledgerIds(repo: string, findings: Finding[]): Set<string> | null {
  const abs = join(repo, LEDGER);
  if (!existsSync(abs)) return null;
  const bad = lstatSync(abs).isSymbolicLink() || !lstatSync(abs).isFile();
  if (bad) { findings.push(hard('BEAD_LEDGER_INVALID', LEDGER, 'ledger must be a regular non-symlink file')); return new Set(); }
  const ids = new Set<string>();
  for (const [i, line] of readFileSync(abs, 'utf8').split('\n').entries()) {
    if (line.trim() === '') continue;
    const parsed = parseStrictJson(line);
    const id = parsed.ok && isRecord(parsed.value) ? parsed.value['id'] : undefined;
    const ok = typeof id === 'string' && /^[a-z0-9][a-z0-9._-]*$/.test(id);
    const problem = !ok ? 'not a JSON object with a valid non-empty string id' : ids.has(id) ? `duplicate bead id ${id}` : null;
    if (problem !== null) findings.push(hard('BEAD_LEDGER_INVALID', `${LEDGER}:${i + 1}`, problem));
    else if (ok) ids.add(id);
  }
  return ids;
}

function checkForbiddenGitRefs(repo: string, findings: Finding[]): void {
  const refsRoot = join(repo, '.git', 'refs');
  if (!existsSync(refsRoot) || !lstatSync(refsRoot).isDirectory()) return;
  if (existsSync(join(refsRoot, 'entire'))) findings.push(hard('RAW_TRANSCRIPT_IN_TREE', '.git/refs/entire', 'forbidden entire transcript git ref'));
  const headsDir = join(refsRoot, 'heads');
  const heads = existsSync(headsDir) && lstatSync(headsDir).isDirectory() ? readdirSync(headsDir).filter((n) => /^entire\b/i.test(n)) : [];
  for (const name of heads) findings.push(hard('RAW_TRANSCRIPT_IN_TREE', `.git/refs/heads/${name}`, 'forbidden entire checkpoint branch'));
}

/** Runs all ten route classes over `repoDir`. Read-only. */
export function runRouteCheck(repoDir: string, opts: RouteCheckOptions): GateReport {
  const repo = resolve(repoDir);
  const maxAgeMs = (opts.maxScratchDays ?? 14) * DAY_MS;
  const globalRoots = ['global/skills', ...(opts.globalSkillRoots ?? [])].map((r) => r.replace(/\/+$/, ''));
  const files = listFiles(repo, { skipDirs: DEFAULT_SKIP_DIRS });
  const findings: Finding[] = [];
  checkForbiddenGitRefs(repo, findings);
  const ids = ledgerIds(repo, findings);
  const refs: { readonly at: string; readonly id: string }[] = [];
  const changeDirs = new Map<string, boolean>();
  const changesRoot = join(repo, 'openspec', 'changes');
  if (existsSync(changesRoot) && !lstatSync(changesRoot).isSymbolicLink() && lstatSync(changesRoot).isDirectory()) {
    for (const name of readdirSync(changesRoot)) {
      if (name !== 'archive' && lstatSync(join(changesRoot, name)).isDirectory()) changeDirs.set(`openspec/changes/${name}`, false);
    }
  }
  for (const p of files) {
    const abs = join(repo, p);
    const stale = (): boolean => opts.nowMs - statSync(abs).mtimeMs > maxAgeMs;
    if (TRANSCRIPT.test(p)) findings.push(hard('RAW_TRANSCRIPT_IN_TREE', p, 'raw transcripts and .entire/ checkpoints are forbidden in git'));
    if (MEMORY.test(p)) findings.push(hard('MEMORY_STORE_IN_TREE', p, 'cross-house claude-mem stores are forbidden; use per-repo beads/kb'));
    const change = /^openspec\/changes\/([^/]+)\/(.+)$/.exec(p);
    if (change?.[1] !== undefined && change[1] !== 'archive') {
      const key = `openspec/changes/${change[1]}`;
      changeDirs.set(key, (changeDirs.get(key) ?? false) || change[2] === 'proposal.md');
    }
    const text = readText(abs);
    if (text === null) continue;
    if (p !== LEDGER) for (const m of text.matchAll(BEAD_REF)) if (m[1] !== undefined) refs.push({ at: p, id: m[1] });
    const code = CODE_EXT.test(p) && !TEST_PATH.test(p) && !isFenced(p), prose = PROSE_EXT.test(p) && !isFenced(p);
    for (const [i, line] of code || prose ? text.split('\n').entries() : []) {
      const at = `${p}:${i + 1}`;
      if (code && TODO.test(line) && !TRACKER_REF.test(line)) findings.push(hard('ANON_TODO', at, 'deferred work with no tracker ref (bead:bd-x or issue:#n)'));
      if (prose && CAVEAT.test(line)) findings.push(hard('UNFOLDED_CAVEAT', at, 'caveat left in prose: fold it into a bead or an openspec change'));
    }
    const routed = ROUTED_MARKER.test(text);
    if (SCRATCH.test(p) && posix.basename(p) !== '.gitkeep' && !routed && stale()) {
      findings.push(hard('STALE_SCRATCH', p, `scratch older than ${opts.maxScratchDays ?? 14} days: archive it or file a bead`));
    }
    if (HANDOFF.test(p) && !SCRATCH.test(p) && !isArchived(p) && !isFenced(p) && !routed && stale()) {
      findings.push(hard('STALE_HANDOFF', p, `handoff note older than ${opts.maxScratchDays ?? 14} days: archive it or file a bead`));
    }
    const isGlobalSkill = INSTALLED_GLOBAL_SKILL.test(p) || globalRoots.some((r) => p.startsWith(`${r}/`) && SKILL_LEAF.test(p.slice(r.length + 1)));
    const problem = isGlobalSkill ? skillEvalProblem(repo, p) : null;
    if (problem !== null) findings.push(hard('UNEVALED_GLOBAL_SKILL', p, problem));
  }
  for (const [dir, has] of changeDirs) if (!has) findings.push(hard('SPEC_CHANGE_NO_PROPOSAL', dir, 'change folder has no proposal.md'));
  for (const r of refs) if (ids === null || !ids.has(r.id)) findings.push(hard('DANGLING_BEAD_REF', r.at, `bead ${r.id} is not in ${LEDGER}`));
  for (const g of checkRepoGuards(repo)) findings.push(hard(g.code.toUpperCase().replace(/[^A-Z0-9]+/g, '_'), g.file, g.message));
  return report(GATE, findings, { files: files.length, classes: ROUTE_CLASSES.length });
}
