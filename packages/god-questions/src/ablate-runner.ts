// The runner that feeds skill-ablate.ts real data (Lauren's P-46, pstack /no-prose step 3).
//   siso-skill-ablate-run <suite.json> [--out f] [--root d] [--replicates N] [--runner mod.ts] [--dry-run] [--keep] [--json]
//   exit 0 keep-full / keep-domain, 1 delete-to-minimal / invalid, 2 bad input or eval-hygiene failure (fails closed).
// Each (case, arm, replicate) cell runs in a fresh neutral directory: case setupCmd, then arm setupCmd, then the agent
// (default `claude -p --no-session-persistence --output-format stream-json`), then gradeCmd (passed = exit 0).
// Tokens and opened files come from the transcript, every run goes into ablate(), and the receipt is deterministic:
// sorted rows, normalized paths, no clock.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ablate, type Ablation, type Arm, type Run } from './skill-ablate.ts';

export const RECEIPT_SCHEMA = 'siso.skill-ablate-receipt/1';
export const ARMS: readonly Arm[] = ['full', 'domain', 'minimal'];
/** Words that tell an agent it is being measured (pstack playbooks/eval.md). Never in a prompt or a directory it can see. */
export const BANNED_WORDS = ['eval', 'test-arm', 'judge', 'candidate', 'rubric', 'ablation', 'control-arm'] as const;
export const MIN_CASES = 3;
export const MIN_REPLICATES = 3;
export const DEFAULT_REPLICATES = 5;
const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;

export interface ArmSpec { setupCmd?: string; env?: Record<string, string>; skills?: string[] }
export interface CaseSpec { caseId: string; prompt: string; gradeCmd: string; workDirTemplate: string; setupCmd?: string; arms?: Partial<Record<Arm, ArmSpec>> }
export interface SuiteSpec {
  model?: string; permissionMode: string; timeoutMs: number; seed?: number; replicates: number;
  cases: CaseSpec[]; arms: Record<Arm, ArmSpec>; preregistration?: unknown;
}

// ---------- parsing ----------
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strOpt = (o: Record<string, unknown>, k: string, where: string): string | undefined => {
  const v = o[k];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new Error(`${where}: ${k} must be a string`);
  return v;
};
const strReq = (o: Record<string, unknown>, k: string, where: string): string => {
  const v = strOpt(o, k, where);
  if (v === undefined || v.trim() === '') throw new Error(`${where}: ${k} is required`);
  return v;
};

function parseArm(v: unknown, where: string): ArmSpec {
  if (!isObj(v)) throw new Error(`${where} must be an object`);
  const out: ArmSpec = {};
  const setupCmd = strOpt(v, 'setupCmd', where);
  if (setupCmd !== undefined) out.setupCmd = setupCmd;
  if (v['env'] !== undefined) {
    const env = v['env'];
    if (!isObj(env) || !Object.values(env).every((x) => typeof x === 'string')) throw new Error(`${where}: env must map names to strings`);
    out.env = env as Record<string, string>;
  }
  if (v['skills'] !== undefined) {
    const s = v['skills'];
    if (!Array.isArray(s) || !s.every((x) => typeof x === 'string')) throw new Error(`${where}: skills must be an array of names`);
    out.skills = s as string[];
  }
  return out;
}

export function parseSuite(text: string): SuiteSpec {
  let j: unknown;
  try { j = JSON.parse(text); } catch (e) { throw new Error(`suite is not JSON: ${(e as Error).message}`); }
  if (!isObj(j)) throw new Error('suite must be a JSON object');
  if (!Array.isArray(j['cases'])) throw new Error('suite: cases must be an array');
  if (!isObj(j['arms'])) throw new Error('suite: arms must be an object with full, domain and minimal');
  const armsIn = j['arms'];
  const arms = {} as Record<Arm, ArmSpec>;
  for (const a of ARMS) arms[a] = parseArm(armsIn[a], `arms.${a}`);
  const cases = j['cases'].map((c: unknown, i: number): CaseSpec => {
    const where = `cases[${i}]`;
    if (!isObj(c)) throw new Error(`${where} must be an object`);
    const out: CaseSpec = { caseId: strReq(c, 'caseId', where), prompt: strReq(c, 'prompt', where), gradeCmd: strReq(c, 'gradeCmd', where), workDirTemplate: strReq(c, 'workDirTemplate', where) };
    const setupCmd = strOpt(c, 'setupCmd', where);
    if (setupCmd !== undefined) out.setupCmd = setupCmd;
    if (c['arms'] !== undefined) {
      const ca = c['arms'];
      if (!isObj(ca)) throw new Error(`${where}: arms must be an object`);
      const over: Partial<Record<Arm, ArmSpec>> = {};
      for (const k of Object.keys(ca)) {
        if (!ARMS.includes(k as Arm)) throw new Error(`${where}: unknown arm ${k}`);
        over[k as Arm] = parseArm(ca[k], `${where}.arms.${k}`);
      }
      out.arms = over;
    }
    return out;
  });
  const replicates = j['replicates'] ?? DEFAULT_REPLICATES;
  if (!Number.isInteger(replicates)) throw new Error('suite: replicates must be an integer');
  const timeoutMs = j['timeoutMs'] ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || (timeoutMs as number) <= 0) throw new Error('suite: timeoutMs must be a positive integer');
  const suite: SuiteSpec = { permissionMode: strOpt(j, 'permissionMode', 'suite') ?? 'bypassPermissions', timeoutMs: timeoutMs as number, replicates: replicates as number, cases, arms };
  const model = strOpt(j, 'model', 'suite');
  if (model !== undefined) suite.model = model;
  if (j['seed'] !== undefined) {
    if (!Number.isInteger(j['seed'])) throw new Error('suite: seed must be an integer');
    suite.seed = j['seed'] as number;
  }
  if (j['preregistration'] !== undefined) suite.preregistration = j['preregistration'];
  return suite;
}

// ---------- hygiene (fails closed) ----------
const bannedIn = (text: string): string[] =>
  BANNED_WORDS.filter((w) => new RegExp(`(?<![a-z])${w.replace(/[-]/g, '\\-')}`, 'i').test(text));

export interface Hygiene { ok: boolean; problems: string[] }
/** Everything an agent can see: each prompt, each directory template, the root, and arm env values (they reach its env). */
export function hygiene(suite: SuiteSpec, root?: string): Hygiene {
  const problems: string[] = [];
  if (suite.cases.length < MIN_CASES) problems.push(`only ${suite.cases.length} case(s); need >= ${MIN_CASES}`);
  if (suite.replicates < MIN_REPLICATES) problems.push(`replicates ${suite.replicates}; need >= ${MIN_REPLICATES}`);
  const ids = suite.cases.map((c) => c.caseId);
  const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dup.length) problems.push(`duplicate caseId: ${[...new Set(dup)].join(', ')}`);
  const flag = (what: string, text: string): void => {
    const hit = bannedIn(text);
    if (hit.length) problems.push(`${what} contains eval-awareness word(s) ${hit.map((w) => `"${w}"`).join(', ')}`);
  };
  for (const c of suite.cases) {
    flag(`${c.caseId}: prompt`, c.prompt);
    flag(`${c.caseId}: workDirTemplate`, c.workDirTemplate.replaceAll('{cell}', ''));
    if (!c.workDirTemplate.startsWith('{cell}')) problems.push(`${c.caseId}: workDirTemplate must start with {cell} so every run gets a fresh directory`);
    for (const a of ARMS) for (const [k, v] of Object.entries(armFor(suite, c, a).env ?? {})) flag(`${c.caseId}/${a}: env ${k}`, `${k}=${v}`);
  }
  if (root !== undefined) flag('root directory', root);
  return { ok: problems.length === 0, problems };
}

export function armFor(suite: SuiteSpec, c: CaseSpec, a: Arm): ArmSpec {
  const base = suite.arms[a];
  const over = c.arms?.[a] ?? {};
  const merged: ArmSpec = { ...base, ...over };
  if (base.env || over.env) merged.env = { ...base.env, ...over.env };
  return merged;
}

// ---------- determinism helpers ----------
const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : isObj(v) ? Object.fromEntries(Object.keys(v).toSorted().map((k) => [k, canon(v[k])])) : v);
export const fingerprint = (suite: SuiteSpec): string => createHash('sha256').update(JSON.stringify(canon(suite))).digest('hex');

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Cell { caseId: string; arm: Arm; replicate: number; slot: string }
/** Every (case, arm, replicate), shuffled by the recorded seed so arm order cannot drift with time of day or cache warmth. */
export function planCells(suite: SuiteSpec, fp: string): { seed: number; cells: Cell[] } {
  const seed = suite.seed ?? Number.parseInt(fp.slice(0, 8), 16);
  const cells: Cell[] = [];
  for (const c of suite.cases) for (const arm of ARMS) for (let r = 1; r <= suite.replicates; r++) {
    cells.push({ caseId: c.caseId, arm, replicate: r, slot: createHash('sha256').update(`${fp}|${c.caseId}|${arm}|${r}`).digest('hex').slice(0, 10) });
  }
  const rnd = mulberry32(seed);
  for (let i = cells.length - 1; i > 0; i--) {
    const k = Math.floor(rnd() * (i + 1));
    [cells[i], cells[k]] = [cells[k] as Cell, cells[i] as Cell];
  }
  return { seed, cells };
}

// ---------- transcript audit ----------
export interface TranscriptAudit { tokens: number; opened: string[]; skillCalls: string[]; commandNames: string[] }

const PATH_IN_SHELL = /(?:~|\.{0,2}\/)?[\w.@+-]*(?:\/[\w.@+-]+)+/g;
/** Claude stream-json: tokens = sum over unique assistant messages of input + cache creation + cache read + output. */
export function auditTranscript(text: string): TranscriptAudit {
  const usageById = new Map<string, number>();
  let anon = 0;
  let resultTokens = 0;
  const opened = new Set<string>();
  const skillCalls = new Set<string>();
  const commandNames = new Set<string>();
  const sumUsage = (u: unknown): number => {
    if (!isObj(u)) return 0;
    return ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'].reduce((s, k) => s + (typeof u[k] === 'number' ? (u[k] as number) : 0), 0);
  };
  const scanText = (s: string): void => { for (const m of s.matchAll(/<command-name>\/?([^<\s]+)<\/command-name>/g)) if (m[1]) commandNames.add(m[1]); };
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    let ev: unknown;
    try { ev = JSON.parse(t); } catch { continue; }
    if (!isObj(ev)) continue;
    if (ev['type'] === 'result') { resultTokens = sumUsage(ev['usage']); continue; }
    const msg = ev['message'];
    if (!isObj(msg)) continue;
    if (ev['type'] === 'assistant' && msg['usage'] !== undefined) {
      const n = sumUsage(msg['usage']);
      if (typeof msg['id'] === 'string') usageById.set(msg['id'], n);
      else anon += n;
    }
    const content = msg['content'];
    if (typeof content === 'string') { scanText(content); continue; }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!isObj(block)) continue;
      if (block['type'] === 'text' && typeof block['text'] === 'string') scanText(block['text']);
      if (block['type'] !== 'tool_use' || !isObj(block['input'])) continue;
      const input = block['input'];
      const name = block['name'];
      if (name === 'Read' && typeof input['file_path'] === 'string') opened.add(input['file_path']);
      else if (name === 'NotebookRead' && typeof input['notebook_path'] === 'string') opened.add(input['notebook_path']);
      else if (name === 'Skill') { const s = input['skill'] ?? input['command'] ?? input['name']; if (typeof s === 'string') skillCalls.add(s.replace(/^\//, '')); }
      else if (name === 'Bash' && typeof input['command'] === 'string') {
        for (const m of input['command'].matchAll(PATH_IN_SHELL)) if (/\/skills\/|SKILL\.md$/.test(m[0])) opened.add(m[0]);
      }
    }
  }
  const assistantTokens = [...usageById.values()].reduce((s, x) => s + x, anon);
  return { tokens: assistantTokens > 0 ? assistantTokens : resultTokens, opened: [...opened].toSorted(), skillCalls: [...skillCalls].toSorted(), commandNames: [...commandNames].toSorted() };
}

export function skillOpened(skill: string, a: TranscriptAudit): boolean {
  const named = (x: string): boolean => x === skill || x.endsWith(`:${skill}`);
  return a.skillCalls.some(named) || a.commandNames.some(named) || a.opened.some((p) => p.includes(`/skills/${skill}/`));
}

// ---------- receipt (pure) ----------
export interface CellResult {
  caseId: string; arm: Arm; replicate: number; passed: boolean; tokens: number; agentExit: number; gradeExit: number;
  installedSkills: string[]; domainSkills: string[]; audit: TranscriptAudit;
}
export interface OpenedArmStats { runs: number; runsOpeningAnySkill: number; skillOpenRuns: Record<string, number>; files: Record<string, number> }
export interface UnreadSkill { skill: string; installedRuns: number; arms: Arm[]; recommendation: string }
export interface Leak { kind: 'minimal-skill-open' | 'path-open'; caseId: string; arm: Arm; replicate: number; detail: string }
export interface Receipt {
  schema: typeof RECEIPT_SCHEMA;
  fingerprint: { algorithm: 'sha256'; suite: string };
  model: string | null; permissionMode: string; seed: number; replicates: number; cases: string[];
  order: string[]; preregistration: unknown;
  decision: Ablation['decision']; reasons: string[];
  ablation: Ablation; results: Run[];
  cells: Array<Omit<CellResult, 'audit' | 'domainSkills'> & { opened: string[]; skillsOpened: string[] }>;
  openedFileStats: Record<Arm, OpenedArmStats>; unreadSkills: UnreadSkill[]; leaks: Leak[];
}

const sortObj = (o: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(o).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const cellKey = (c: { caseId: string; arm: Arm; replicate: number }): string => `${c.caseId}/${c.arm}/${c.replicate}`;
const byCell = (a: { caseId: string; arm: Arm; replicate: number }, b: { caseId: string; arm: Arm; replicate: number }): number =>
  a.caseId < b.caseId ? -1 : a.caseId > b.caseId ? 1 : ARMS.indexOf(a.arm) - ARMS.indexOf(b.arm) || a.replicate - b.replicate;

export function buildReceipt(suite: SuiteSpec, fp: string, seed: number, order: readonly Cell[], results: readonly CellResult[]): Receipt {
  const rows = results.toSorted(byCell);
  const runs: Run[] = rows.map((r) => ({ caseId: r.caseId, arm: r.arm, replicate: r.replicate, passed: r.passed, tokens: r.tokens }));
  const ablation = ablate(runs);
  const skillsOf = (r: CellResult): string[] => r.installedSkills.filter((s) => skillOpened(s, r.audit));

  const openedFileStats = {} as Record<Arm, OpenedArmStats>;
  for (const a of ARMS) {
    const rs = rows.filter((r) => r.arm === a);
    const skillOpenRuns: Record<string, number> = {};
    const files: Record<string, number> = {};
    let any = 0;
    for (const r of rs) {
      const opened = skillsOf(r);
      if (opened.length || r.audit.opened.some((p) => p.endsWith('/SKILL.md'))) any++;
      for (const s of opened) skillOpenRuns[s] = (skillOpenRuns[s] ?? 0) + 1;
      for (const f of r.audit.opened) files[f] = (files[f] ?? 0) + 1;
    }
    openedFileStats[a] = { runs: rs.length, runsOpeningAnySkill: any, skillOpenRuns: sortObj(skillOpenRuns), files: sortObj(files) };
  }

  const installed = new Map<string, { runs: number; opens: number; arms: Set<Arm> }>();
  for (const r of rows) for (const s of r.installedSkills) {
    const e = installed.get(s) ?? { runs: 0, opens: 0, arms: new Set<Arm>() };
    e.runs++; e.arms.add(r.arm);
    if (skillOpened(s, r.audit)) e.opens++;
    installed.set(s, e);
  }
  const unreadSkills: UnreadSkill[] = [...installed.entries()].filter(([, e]) => e.opens === 0).toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([skill, e]) => ({
    skill, installedRuns: e.runs, arms: ARMS.filter((a) => e.arms.has(a)),
    recommendation: 'never opened in any run: stamp disable-model-invocation: true now; delete after 30 days of real sessions with 0 opens',
  }));

  const leaks: Leak[] = [];
  for (const r of rows) {
    if (r.arm === 'minimal') {
      const hits = [...r.audit.skillCalls.map((s) => `skill ${s}`), ...r.audit.opened.filter((p) => p.endsWith('/SKILL.md'))];
      if (hits.length) leaks.push({ kind: 'minimal-skill-open', caseId: r.caseId, arm: r.arm, replicate: r.replicate, detail: hits.join(', ') });
    } else if (r.arm === 'domain' && r.domainSkills.length) {
      const off = skillsOf(r).filter((s) => !r.domainSkills.includes(s));
      if (off.length) leaks.push({ kind: 'path-open', caseId: r.caseId, arm: r.arm, replicate: r.replicate, detail: off.join(', ') });
    }
  }
  const minimalLeaks = leaks.filter((l) => l.kind === 'minimal-skill-open');
  const reasons = [...ablation.reasons];
  let decision = ablation.decision;
  if (minimalLeaks.length) {
    decision = 'invalid';
    reasons.push(`${minimalLeaks.length} minimal run(s) opened a skill (${minimalLeaks.map(cellKey).join(', ')}): the minimal arm leaked, re-run those cells`);
  }

  return {
    schema: RECEIPT_SCHEMA,
    fingerprint: { algorithm: 'sha256', suite: fp },
    model: suite.model ?? null, permissionMode: suite.permissionMode, seed, replicates: suite.replicates,
    cases: suite.cases.map((c) => c.caseId).toSorted(),
    order: order.map(cellKey), preregistration: suite.preregistration ?? null,
    decision, reasons, ablation, results: runs,
    cells: rows.map((r) => ({ caseId: r.caseId, arm: r.arm, replicate: r.replicate, passed: r.passed, tokens: r.tokens, agentExit: r.agentExit, gradeExit: r.gradeExit, installedSkills: r.installedSkills, opened: r.audit.opened, skillsOpened: skillsOf(r) })),
    openedFileStats, unreadSkills, leaks,
  };
}

// ---------- orchestration ----------
export interface AgentCall { prompt: string; workDir: string; env: Record<string, string>; model: string | undefined; permissionMode: string; timeoutMs: number }
export interface AgentResult { transcript: string; exitCode: number }
export type AgentRunner = (call: AgentCall) => AgentResult | Promise<AgentResult>;
/** Runs a shell command; returns its exit code (a signal or timeout counts as a failure). */
export type Shell = (cmd: string, cwd: string, env: Record<string, string>, timeoutMs: number) => number;

export const shShell: Shell = (cmd, cwd, env, timeoutMs) => {
  const r = spawnSync('sh', ['-c', cmd], { cwd, env, timeout: timeoutMs, stdio: ['ignore', 'ignore', 'inherit'] });
  return r.status ?? 124;
};

export const claudeRunner: AgentRunner = (c) => {
  const args = ['-p', c.prompt, '--no-session-persistence', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--permission-mode', c.permissionMode];
  if (c.model) args.push('--model', c.model);
  const r = spawnSync('claude', args, { cwd: c.workDir, env: c.env, timeout: c.timeoutMs, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit'] });
  return { transcript: r.stdout ?? '', exitCode: r.status ?? 124 };
};

export function discoverSkills(dirs: readonly string[]): string[] {
  const out = new Set<string>();
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    for (const e of readdirSync(d, { withFileTypes: true })) if ((e.isDirectory() || e.isSymbolicLink()) && existsSync(join(d, e.name, 'SKILL.md'))) out.add(e.name);
  }
  return [...out].toSorted();
}

/** Rewrites run-specific absolute prefixes so the same behaviour yields the same receipt bytes. */
export function normalizeAudit(a: TranscriptAudit, prefixes: ReadonlyArray<readonly [string, string]>): TranscriptAudit {
  const sorted = prefixes.toSorted((x, y) => y[0].length - x[0].length);
  const norm = (p: string): string => { for (const [from, to] of sorted) if (from && (p === from || p.startsWith(`${from}/`))) return to + p.slice(from.length); return p; };
  return { ...a, opened: [...new Set(a.opened.map(norm))].toSorted() };
}

export interface RunOptions { root: string; suiteDir: string; runner: AgentRunner; shell?: Shell; keep?: boolean; baseEnv?: Record<string, string>; onCell?: (c: Cell, i: number, n: number) => void }

export async function runSuite(suite: SuiteSpec, o: RunOptions): Promise<Receipt> {
  const fp = fingerprint(suite);
  const { seed, cells } = planCells(suite, fp);
  const shell = o.shell ?? shShell;
  const baseEnv = o.baseEnv ?? (Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<string, string>);
  const results: CellResult[] = [];
  let i = 0;
  for (const cell of cells) {
    o.onCell?.(cell, ++i, cells.length);
    const c = suite.cases.find((x) => x.caseId === cell.caseId) as CaseSpec;
    const arm = armFor(suite, c, cell.arm);
    const cellDir = join(o.root, `ws-${cell.slot}`);
    const workDir = c.workDirTemplate.replaceAll('{cell}', cellDir);
    const configDir = join(cellDir, '.cfg');
    const heldDir = join(cellDir, '.held');
    rmSync(cellDir, { recursive: true, force: true });
    for (const d of [workDir, configDir, heldDir]) mkdirSync(d, { recursive: true });
    const sub = (v: string): string => v.replaceAll('{cell}', cellDir).replaceAll('{config}', configDir).replaceAll('{work}', workDir);
    // Setup and grading know the case and arm; the agent's env does not.
    const harnessEnv = { ...baseEnv, WORK_DIR: workDir, CONFIG_DIR: configDir, CELL_PRIVATE: heldDir, SUITE_DIR: o.suiteDir, SISO_ARM: cell.arm, SISO_CASE: cell.caseId };
    try {
      for (const [what, cmd] of [['case setupCmd', c.setupCmd], ['arm setupCmd', arm.setupCmd]] as const) {
        if (!cmd) continue;
        const code = shell(cmd, workDir, harnessEnv, suite.timeoutMs);
        if (code !== 0) throw new Error(`${cellKey(cell)}: ${what} exited ${code}; fix the setup, no runs were scored`);
      }
      const installedSkills = [...new Set([...discoverSkills([join(configDir, 'skills'), ...['.claude', '.agents', '.codex'].map((d) => join(workDir, d, 'skills'))]), ...(arm.skills ?? [])])].toSorted();
      const agentEnv: Record<string, string> = { ...baseEnv, CLAUDE_CONFIG_DIR: configDir };
      for (const [k, v] of Object.entries(arm.env ?? {})) agentEnv[k] = sub(v);
      const out = await o.runner({ prompt: c.prompt, workDir, env: agentEnv, model: suite.model, permissionMode: suite.permissionMode, timeoutMs: suite.timeoutMs });
      const audit = normalizeAudit(auditTranscript(out.transcript), [[workDir, '<work>'], [configDir, '<config>'], [cellDir, '<cell>'], [homedir(), '~']]);
      const gradeExit = shell(c.gradeCmd, workDir, harnessEnv, suite.timeoutMs);
      const domainSkills = cell.arm === 'domain' ? armFor(suite, c, 'domain').skills ?? [] : [];
      results.push({ caseId: cell.caseId, arm: cell.arm, replicate: cell.replicate, passed: gradeExit === 0, tokens: audit.tokens, agentExit: out.exitCode, gradeExit, installedSkills, domainSkills, audit });
    } finally {
      if (!o.keep) rmSync(cellDir, { recursive: true, force: true });
    }
  }
  return buildReceipt(suite, fp, seed, cells, results);
}

// ---------- CLI ----------
export interface Sink { write(s: string): unknown }
export interface Io { out: Sink; err: Sink }
export interface CliDeps { runner?: AgentRunner; shell?: Shell; baseEnv?: Record<string, string> }
const USAGE = 'usage: siso-skill-ablate-run <suite.json> [--out .siso/receipts/skill-ablate.json] [--root <dir>] [--replicates N] [--runner <module.ts>] [--dry-run] [--keep] [--json]\n';

export async function mainAblateRun(argv: readonly string[], io: Io = { out: process.stdout, err: process.stderr }, deps: CliDeps = {}): Promise<number> {
  const valued = ['out', 'root', 'replicates', 'runner'];
  const bare = ['dry-run', 'keep', 'json'];
  const flags = new Map<string, string | true>();
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (!a.startsWith('--')) { rest.push(a); continue; }
    const k = a.slice(2);
    if (bare.includes(k)) flags.set(k, true);
    else if (valued.includes(k)) { const v = argv[++i]; if (v === undefined) { io.err.write(`siso-skill-ablate-run: --${k} needs a value\n`); return 2; } flags.set(k, v); }
    else { io.err.write(`siso-skill-ablate-run: unknown argument ${a}\n${USAGE}`); return 2; }
  }
  const val = (k: string): string | undefined => { const v = flags.get(k); return typeof v === 'string' ? v : undefined; };
  const path = rest[0];
  if (!path) { io.err.write(USAGE); return 2; }
  let suite: SuiteSpec;
  try {
    suite = parseSuite(readFileSync(path, 'utf8'));
    const reps = val('replicates');
    if (reps !== undefined) { const n = Number(reps); if (!Number.isInteger(n)) throw new Error('--replicates must be an integer'); suite.replicates = n; }
  } catch (e) { io.err.write(`siso-skill-ablate-run: ${(e as Error).message}\n`); return 2; }
  const root = resolve(val('root') ?? join(tmpdir(), 'ws-runs'));
  const h = hygiene(suite, root);
  if (!h.ok) {
    io.err.write(`siso-skill-ablate-run: REFUSED before any run (eval hygiene):\n${h.problems.map((p) => `  - ${p}`).join('\n')}\nFix: use organic, project-shaped prompts and directory names, >= ${MIN_CASES} cases and >= ${MIN_REPLICATES} replicates.\nSee: packages/god-questions/src/ablate-runner.ts (BANNED_WORDS)\n`);
    return 2;
  }
  const fp = fingerprint(suite);
  if (flags.has('dry-run')) {
    const { seed, cells } = planCells(suite, fp);
    const plan = { fingerprint: fp, seed, replicates: suite.replicates, cases: suite.cases.map((c) => c.caseId), cells: cells.length, hygiene: 'clean' };
    if (flags.has('json')) io.out.write(`${JSON.stringify(plan, null, 2)}\n`);
    else io.out.write(`DRY-RUN hygiene clean: ${plan.cases.length} cases x 3 arms x ${suite.replicates} replicates = ${cells.length} runs, seed ${seed}, suite sha256 ${fp}\n`);
    return 0;
  }
  let runner = deps.runner ?? claudeRunner;
  const mod = val('runner');
  if (mod !== undefined) {
    try {
      const m = (await import(pathToFileURL(resolve(mod)).href)) as { default?: unknown };
      if (typeof m.default !== 'function') throw new Error(`${mod} has no default export function`);
      runner = m.default as AgentRunner;
    } catch (e) { io.err.write(`siso-skill-ablate-run: --runner: ${(e as Error).message}\n`); return 2; }
  }
  let receipt: Receipt;
  try {
    mkdirSync(root, { recursive: true });
    const opts: RunOptions = { root, suiteDir: dirname(resolve(path)), runner, keep: flags.has('keep'), onCell: (c, i, n) => io.err.write(`[${i}/${n}] ${c.caseId} ${c.arm} r${c.replicate}\n`) };
    if (deps.shell) opts.shell = deps.shell;
    if (deps.baseEnv) opts.baseEnv = deps.baseEnv;
    receipt = await runSuite(suite, opts);
  } catch (e) { io.err.write(`siso-skill-ablate-run: ${(e as Error).message}\n`); return 2; }
  const out = resolve(val('out') ?? '.siso/receipts/skill-ablate.json');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(receipt, null, 2)}\n`);
  if (flags.has('json')) io.out.write(`${JSON.stringify(receipt, null, 2)}\n`);
  else io.out.write(`${receipt.decision === 'keep-full' || receipt.decision === 'keep-domain' ? 'KEEP' : 'REFUSED'} decision=${receipt.decision} lift(full)=${receipt.ablation.lift.full} lift(domain)=${receipt.ablation.lift.domain} unread=${receipt.unreadSkills.length} leaks=${receipt.leaks.length} receipt=${out}\n${receipt.reasons.map((r) => `  - ${r}`).join('\n')}${receipt.reasons.length ? '\n' : ''}`);
  return receipt.decision === 'keep-full' || receipt.decision === 'keep-domain' ? 0 : 1;
}
