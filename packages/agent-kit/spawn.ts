// spawn: one spec births an agent home, so every agent of a kind starts from one shape. templates/<kind>/ renders into home ({{name}} or
// {{name|default}} from vars, plus id, kind, home, date), _parent/ beside it (family rules), minus any .tmpl suffix; skills link from <root>/[group/]<id>.
// `launch` (optional object) rides along into agent.json untouched for the fleet launcher; Bedrock never reads it. bin/ files are executable.
// Files already there are kept (their agent may have improved them); any problem refuses before a byte is written.
// Every write records what it rendered in <home>/.agent-kit/spawn.json (kit ref, kind, birth date, sha256 per template file), so
// upgradeAgent can tell a file nobody touched (re-render it with today's template) from one its agent improved (keep it).
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { isRecord, parseStrictJson, sha256, writeFileWhole } from '../contract/contract.api.ts';
import { readTree } from '../rewrite-gates/index.ts';

export const SPAWN_SCHEMA = 'siso.agent-spawn/1';
export const SPAWN_RECORD = '.agent-kit/spawn.json';
export const SPAWN_RECORD_SCHEMA = 'siso.agent-kit-spawn-record/1';
export const TEMPLATES_DIR = join(import.meta.dirname, 'templates');
/** Turn-0 ceilings, the same the skills gate holds: AGENTS.md and CLAUDE.md in bytes, a SKILL.md in lines. */
export const BOOT_MAX_BYTES = 4096;
const SKILL_MAX_LINES = 120;
export const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
export type HarnessTarget = 'claude' | 'codex' | 'antigravity';
export const isOneOf = <T extends string>(all: readonly T[], v: unknown): v is T => typeof v === 'string' && all.some((x) => x === v);
const SKILL_TARGET_DIR: Readonly<Record<HarnessTarget, string>> = {
  claude: '.claude/skills', codex: '.codex/skills', antigravity: '.agents/skills',
};
const KEYS = new Set(['schema', 'id', 'kind', 'home', 'vars', 'skills', 'skillRoots', 'launch', 'targets']), PARENT = '_parent/';
export interface SpawnOptions { readonly templates?: string; readonly dryRun?: boolean; readonly at?: string; readonly ref?: string }
export interface SpawnResult { readonly ok: boolean; readonly errors: readonly string[]; readonly written: readonly string[]; readonly kept: readonly string[] }
/** write: missing. upgrade: still the recorded (or --from) render. current: already today's render. improved: anything else, kept. */
export type UpgradeStatus = 'write' | 'upgrade' | 'current' | 'improved';
export interface UpgradeFile { readonly out: string; readonly path: string; readonly status: UpgradeStatus }
export interface UpgradeResult { readonly ok: boolean; readonly errors: readonly string[]; readonly files: readonly UpgradeFile[] }
export interface SpawnRecord {
  readonly schema: string; readonly ref: string; readonly kind: string; readonly at: string; readonly files: Readonly<Record<string, string>>;
}
interface Spec {
  readonly kind: string; readonly home: string; readonly env: Record<string, unknown>
  readonly skills: string[]; readonly skillRoots: string[]; readonly targets: readonly HarnessTarget[]
}
interface TemplateFile { readonly out: string; readonly to: string; readonly text: string }
const there = (p: string): boolean => { try { lstatSync(p); return true; } catch { return false; } };
const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const dirs = (r: string): string[] => (existsSync(r) ? readdirSync(r, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(r, d.name)) : []);

/** Why an always-on file is over its Turn-0 cap (null when it fits or is not always-on). */
function bootProblem(rel: string, bytes: Buffer): string | null {
  const name = basename(rel);
  const lines = bytes.toString('utf8').replace(/\n$/, '').split('\n').length;
  if (name === 'SKILL.md' && lines > SKILL_MAX_LINES) return `${rel} is ${lines} lines, over the ${SKILL_MAX_LINES}-line skill cap`;
  const boot = name === 'AGENTS.md' || name === 'CLAUDE.md';
  return boot && bytes.length > BOOT_MAX_BYTES ? `${rel} is ${bytes.length} bytes, over the ${BOOT_MAX_BYTES}-byte boot cap` : null;
}

/** Checks a spec; on success the render environment (vars plus id, kind, home; date is added per call). */
function validate(raw: unknown, root: string, errors: string[]): Spec | null {
  const spec = isRecord(raw) ? raw : {}, { id, kind, home, vars, skills, skillRoots } = spec;
  errors.push(...Object.keys(spec).filter((k) => !KEYS.has(k)).map((k) => `unknown key "${k}"`));
  if (spec['schema'] !== SPAWN_SCHEMA) errors.push(`schema must be ${SPAWN_SCHEMA}`);
  if (typeof id !== 'string' || !AGENT_ID.test(id)) errors.push('id must be a lowercase agent id (letters, digits, dashes)');
  if (typeof kind !== 'string' || !AGENT_ID.test(kind) || !existsSync(join(root, kind))) errors.push(`kind must name a template dir in ${root}`);
  if (typeof home !== 'string' || !isAbsolute(home)) errors.push('home must be an absolute path');
  if (!isRecord(vars) || !Object.values(vars).every((v) => typeof v === 'string')) errors.push('vars must map names to strings');
  if (!texts(skills) || !texts(skillRoots) || skills.some((s) => !AGENT_ID.test(s))) errors.push('skills (skill ids) and skillRoots must be string lists');
  if ('launch' in spec && !isRecord(spec['launch'])) errors.push('launch must be a JSON object (passed through to agent.json untouched)');
  const rawTargets = spec['targets'];
  const validTargets: readonly HarnessTarget[] = ['claude', 'codex', 'antigravity'];
  let targets: HarnessTarget[] = ['claude'];
  if (rawTargets !== undefined) {
    if (!Array.isArray(rawTargets) || rawTargets.length === 0 || !rawTargets.every((t) => isOneOf(validTargets, t))) {
      errors.push('targets must be a non-empty list of claude | codex | antigravity');
    } else targets = [...new Set(rawTargets)];
  }
  if (errors.length > 0 || typeof kind !== 'string' || typeof home !== 'string' || !isRecord(vars) || !texts(skills) || !texts(skillRoots)) return null;
  return { kind, home, env: { ...vars, id, kind, home }, skills, skillRoots, targets };
}

/** The template's files and where each lands: _parent/ beside the home, the rest inside it, .tmpl dropped. */
const placed = (tree: ReadonlyMap<string, string>, home: string): TemplateFile[] => [...tree].map(([rel, text]) => ({ text, out: rel.replace(/\.tmpl$/, '') }))
  .map(({ text, out }) => ({ text, out, to: out.startsWith(PARENT) ? join(dirname(home), out.slice(PARENT.length)) : join(home, out) }));

/** Fills {{name}} and {{name|default}}; a hole with neither is an error on `rel`. */
const filler = (env: Record<string, unknown>, kind: string, errors: string[]) => (rel: string, text: string): string =>
  text.replaceAll(/\{\{(\w+)(?:\|([^}]*))?\}\}/g, (hole: string, name: string, dflt?: string) =>
    [env[name], dflt].find((v): v is string => typeof v === 'string') ?? (errors.push(`${kind}/${rel}: no value for ${hole}`), hole));

/** Strict JSON once rendered, and the boot and skill caps: the problems that refuse a write. */
const renderProblems = (kind: string, files: readonly { readonly out: string; readonly text: string }[]): string[] => [
  ...files.filter((f) => f.out.endsWith('.json') && !parseStrictJson(f.text).ok).map((f) => `${kind}/${f.out}: not strict JSON once rendered`),
  ...files.flatMap((f) => bootProblem(f.out, Buffer.from(f.text)) ?? []),
];

/** The kit's ref: a release's release.json, else the git HEAD of the templates' checkout (+dirty when they differ from it), else unknown. */
export function kitRef(root: string): string {
  const release = join(root, '../../../release.json');
  const parsed = existsSync(release) ? parseStrictJson(readFileSync(release, 'utf8')) : null;
  if (parsed?.ok === true && isRecord(parsed.value) && typeof parsed.value['ref'] === 'string') return parsed.value['ref'];
  const git = (...a: string[]) => spawnSync('git', ['-C', root, ...a], { encoding: 'utf8' });
  const head = git('rev-parse', 'HEAD');
  if (head.status !== 0) return 'unknown';
  return `${head.stdout.trim()}${git('status', '--porcelain', '--', '.').stdout.trim() === '' ? '' : '+dirty'}`;
}

/** The record a home carries, or null when it has none (born before records, or by hand). */
export function readSpawnRecord(home: string): SpawnRecord | null | { readonly error: string } {
  const file = join(home, SPAWN_RECORD);
  if (!existsSync(file)) return null;
  const p = parseStrictJson(readFileSync(file, 'utf8'));
  const v = p.ok && isRecord(p.value) ? p.value : null;
  const raw = v !== null && isRecord(v['files']) ? v['files'] : null;
  const files = raw !== null && Object.values(raw).every((h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h)) ? raw : null;
  if (v === null || v['schema'] !== SPAWN_RECORD_SCHEMA || files === null || !['ref', 'kind', 'at'].every((k) => typeof v[k] === 'string')) {
    return { error: `${SPAWN_RECORD} is not a ${SPAWN_RECORD_SCHEMA} record` };
  }
  return { schema: SPAWN_RECORD_SCHEMA, ref: String(v['ref']), kind: String(v['kind']), at: String(v['at']), files: files as Record<string, string> };
}

function writeRecord(home: string, record: SpawnRecord): void {
  const sorted = Object.fromEntries(Object.entries(record.files).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  mkdirSync(join(home, dirname(SPAWN_RECORD)), { recursive: true });
  writeFileSync(join(home, SPAWN_RECORD), `${JSON.stringify({ ...record, files: sorted }, null, 2)}\n`);
}

/** Writes one rendered file: a new one exclusively, an upgrade by rename over it; bin/ is executable. */
function put(f: TemplateFile, replace: boolean): void {
  mkdirSync(dirname(f.to), { recursive: true });
  const exec = f.out.startsWith('bin/') ? { mode: 0o755 } : {};
  if (replace) return writeFileWhole(f.to, f.text, exec);
  writeFileSync(f.to, f.text, { flag: 'wx' });
  if (exec.mode !== undefined) chmodSync(f.to, exec.mode);
}

/** Renders the home a spec (agent.json) describes and, unless dryRun, writes its new files and skill links: all or nothing. */
export function spawnAgent(raw: unknown, opts: SpawnOptions = {}): SpawnResult {
  const errors: string[] = [], root = opts.templates ?? TEMPLATES_DIR;
  const refuse = (): SpawnResult => ({ ok: false, errors, written: [], kept: [] });
  const spec = validate(raw, root, errors);
  if (spec === null) return refuse();
  const { kind, home, skills, skillRoots, targets } = spec;
  const prior = readSpawnRecord(home);
  if (prior !== null && 'error' in prior) errors.push(prior.error);
  const date = (opts.at ?? new Date().toISOString()).slice(0, 10);
  const fill = filler({ ...spec.env, date }, kind, errors);
  const all = placed(readTree(join(root, kind)), home);
  const kept = all.filter((f) => there(f.to)).map((f) => f.to);
  const fresh = all.filter((f) => !there(f.to)).map((f) => ({ out: f.out, to: f.to, text: fill(f.out, f.text) }));
  const spec0 = there(join(home, 'agent.json')) ? [] : [{ out: 'agent.json', text: `${JSON.stringify(raw, null, 2)}\n`, to: join(home, 'agent.json') }];
  errors.push(...renderProblems(kind, [...fresh, ...spec0]));
  const find = (s: string) => skillRoots.flatMap((r) => [join(r, s), ...dirs(r).map((g) => join(g, s))]).find((p) => existsSync(join(p, 'SKILL.md')));
  const links = [...new Set(skills)].flatMap((s) =>
    targets.map((t) => ({ s, from: find(s), to: join(home, SKILL_TARGET_DIR[t], s) }))).filter((l) => !there(l.to));
  for (const l of links) if (l.from === undefined) errors.push(`skill ${l.s}: no <root>/[group/]${l.s}/SKILL.md under ${skillRoots.join(', ')}`);
  if (errors.length > 0) return refuse();
  if (opts.dryRun !== true) {
    for (const f of [...fresh, ...spec0]) put(f, false);
    for (const { from, to } of links) if (from !== undefined) { mkdirSync(dirname(to), { recursive: true }); symlinkSync(from, to); }
    if (fresh.length > 0) {
      const was = prior !== null && !('error' in prior) ? prior : null;
      writeRecord(home, { schema: SPAWN_RECORD_SCHEMA, ref: opts.ref ?? kitRef(root), kind, at: was?.at ?? date,
        files: { ...was?.files, ...Object.fromEntries(fresh.map((f) => [f.out, sha256(Buffer.from(f.text))])) } });
    }
  }
  return { ok: true, errors, written: [...fresh, ...spec0, ...links].map((x) => x.to), kept };
}

/** The kind's template files as they were at a git ref of the kit (the --from baseline), read with git show. */
export function templatesAt(root: string, ref: string, kind: string): Map<string, string> | { readonly error: string } {
  const git = (...a: string[]) => spawnSync('git', ['-C', root, ...a], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const prefix = git('rev-parse', '--show-prefix');
  if (prefix.status !== 0) return { error: `--from needs a git checkout of the kit; ${root} is not one` };
  const base = `${prefix.stdout.trim()}${kind}/`;
  const ls = git('ls-tree', '-r', '--full-tree', '--name-only', ref, '--', base);
  const names = ls.stdout.split('\n').filter((n) => n !== '');
  if (ls.status !== 0 || names.length === 0) return { error: `no ${kind} template at ${ref}` };
  return new Map(names.map((n) => [n.slice(base.length), git('show', `${ref}:${n}`).stdout]));
}

/** Re-renders an existing home with today's template, file by file: a missing file is written, one still exactly as rendered
 *  (the record's hash, or the --from ref's render) is upgraded, one already current is left, and anything else is the agent's
 *  improvement and is kept. Files outside the template are never touched. All or nothing; caps hold; the record is rewritten. */
export function upgradeAgent(raw: unknown, opts: SpawnOptions & { readonly from?: string } = {}): UpgradeResult {
  const errors: string[] = [], root = opts.templates ?? TEMPLATES_DIR;
  const refuse = (): UpgradeResult => ({ ok: false, errors, files: [] });
  const spec = validate(raw, root, errors);
  if (spec === null) return refuse();
  const { kind, home } = spec;
  const record = readSpawnRecord(home);
  if (record !== null && 'error' in record) { errors.push(record.error); return refuse(); }
  if (record !== null && record.kind !== kind) errors.push(`${SPAWN_RECORD} says kind ${record.kind}, the spec says ${kind}`);
  const born = there(join(home, 'agent.json')) ? statSync(join(home, 'agent.json')).mtime.toISOString() : undefined;
  const date = (record?.at ?? opts.at ?? born ?? new Date().toISOString()).slice(0, 10);
  const env = { ...spec.env, date };
  const fill = filler(env, kind, errors);
  const now = placed(readTree(join(root, kind)), home).map((f) => ({ out: f.out, to: f.to, text: fill(f.out, f.text) }));
  const old = new Map<string, string>();
  if (opts.from !== undefined) {
    const tree = templatesAt(root, opts.from, kind);
    if ('error' in tree) errors.push(tree.error);
    else {
      for (const f of placed(tree, home)) {
        const miss: string[] = [], text = filler(env, kind, miss)(f.out, f.text);
        if (miss.length === 0) old.set(f.out, text); // a hole the old template could not fill: no baseline for that file
      }
    }
  }
  const files = now.map((f): UpgradeFile & { readonly f: TemplateFile } => {
    const status = ((): UpgradeStatus => {
      if (!there(f.to)) return 'write';
      const bytes = readFileSync(f.to);
      if (bytes.equals(Buffer.from(f.text))) return 'current';
      const known = record?.files[f.out] === sha256(bytes) || old.get(f.out) === bytes.toString('utf8');
      return known ? 'upgrade' : 'improved';
    })();
    return { out: f.out, path: f.to, status, f };
  });
  errors.push(...renderProblems(kind, files.filter((x) => x.status === 'write' || x.status === 'upgrade').map((x) => x.f)));
  if (errors.length > 0) return refuse();
  if (opts.dryRun !== true) {
    for (const x of files) if (x.status === 'write' || x.status === 'upgrade') put(x.f, x.status === 'upgrade');
    const hashes = Object.fromEntries(files.filter((x) => x.status !== 'improved').map((x) => [x.out, sha256(Buffer.from(x.f.text))]));
    writeRecord(home, { schema: SPAWN_RECORD_SCHEMA, ref: opts.ref ?? kitRef(root), kind, at: date, files: { ...record?.files, ...hashes } });
  }
  return { ok: true, errors, files: files.map(({ out, path, status }) => ({ out, path, status })) };
}
