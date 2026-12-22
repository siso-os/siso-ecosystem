#!/usr/bin/env node
// verify-skills: the skills fleet's own gate. Pure Node >= 22, zero deps, offline. Exit 0 = clean, 1 = findings, 2 = usage error.
//   verify-skills.ts [repo-root] [--today YYYY-MM-DD] [--json]
// Skills: frontmatter is name, description, reviewBy (= folder name; not expired, <= 90 days out), optional disable-model-invocation true|false; <= 120 lines;
// a sh/bash block with a command; every $FLEET/<path> exists; every `node <script>`, `npm run <name>` and radar `--runs N` resolves (skill-commands.ts); no
// hype, filler or "!" in prose. Corpus: SOURCES.json and PEOPLE-GRAPH.json match their schemas and cross-references; a retired wording may not return. Each
// skill.json (siso.skill-eval/1) pins the SKILL.md sha256 and names an existing machineGate. The radar is checked by `siso-radar-bench.ts --check`.
// Turn-0 budget: what every agent loads before its first token: AGENTS.md and CLAUDE.md each <= AGENTS_MD_MAX_BYTES, and
// the sum of every skill's description (the always-loaded index) <= DESCRIPTIONS_MAX_BYTES. A new rule goes into a gate, not prose.
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isRecord, parseStrictJson, readJsonFile, sha256 } from '../packages/contract/contract.api.ts';
import { RADAR_DIR, commandContext, radarFindings, skillCommandFindings } from './skill-commands.ts';

export const MAX_LINES = 120;
export const MAX_REVIEW_DAYS = 90;
/** Byte ceiling on each always-loaded instruction file (AGENTS.md, CLAUDE.md) at the repo root. */
export const AGENTS_MD_MAX_BYTES = 4096;
/** Byte ceiling on the sum of every skill's frontmatter description: the skill index every turn 0 carries. */
export const DESCRIPTIONS_MAX_BYTES = 8192;
/** Byte ceiling on a skill.json `when`: the line a repo that picks the skill carries in its AGENTS.md. */
export const WHEN_MAX_BYTES = 90;
export const TURN0_FILES = ['AGENTS.md', 'CLAUDE.md'];
export const EXPECTED_SKILLS = ['siso-poteto-audit', 'siso-poteto-mode', 'siso-ach-redteam',
  'siso-research-scout', 'siso-benchmark-promoter', 'siso-v3-harvester', 'siso-release-rehearse', 'siso-bedrock-owner',
  'siso-dispatch-brief', 'siso-stop-word-audit', 'siso-evidence-audit', 'siso-deletion-pass', 'siso-reuse-intake', 'siso-audit-to-bedrock',
  'siso-benchmark', 'siso-formal-audit'];
export const SKILL_EVAL_SCHEMA = 'siso.skill-eval/1';
const MANIFEST_KEYS = ['schema', 'machineGate', 'skillSha256', 'audience', 'when'];
const GATE_EXT = /\.(?:[cm]?[jt]s|sh|bash|py)$/;
export const REQUIRED_PEOPLE = ['lauren-tan', 'joran-dirk-greef', 'dex-horthy', 'geoffrey-huntley', 'mitchell-hashimoto',
  'hillel-wayne', 'charity-majors', 'kent-beck', 'simon-willison', 'theo-browne', 'garry-tan'];
const FRONT_KEYS = ['name', 'description', 'reviewBy'];
const ALLOWED_KEYS = new Set([...FRONT_KEYS, 'disable-model-invocation']), BOOL_TEXT = new Set(['true', 'false']); // dmi: true = no Turn-0 load
const BANNED = [/revolutionar/i, /game[- ]chang/i, /\blethal\b/i, /blazing/i, /cutting[- ]edge/i, /best[- ]in[- ]class/i,
  /world[- ]class/i, /\bseamless/i, /supercharg/i, /\bunleash/i, /\bmagic(al)?\b/i, /\bperfected\b/i, /\bultimate\b/i,
  /\binsanely\b/i, /mathematically/i, /\b1,?000x\b/i, /\b10x better\b/i, /it is important to note/i, /as an ai\b/i,
  /let'?s dive/i, /in conclusion/i];
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const BIDS = Array.from({ length: 10 }, (_, i) => `B${String(i + 1).padStart(2, '0')}`);
const FAILED_COUNT = 23;

type Err = (file: string, message: string) => void;
export interface Finding { readonly file: string; readonly message: string }
export interface Turn0 { readonly instructionBytes: Readonly<Record<string, number>>; readonly descriptionBytes: number }
export interface Result { readonly ok: boolean; readonly today: string; readonly skills: number; readonly turn0: Turn0; readonly errors: readonly Finding[] }
type Rec = Record<string, unknown>;
interface Ids { readonly bids: Set<string>; readonly sids: Set<string>; readonly fids: Set<string> }

const dayMs = 86_400_000;
const rec = (v: unknown): Rec => (isRecord(v) ? v : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const text = (v: unknown): string => (typeof v === 'string' ? v : String(v));
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function parseDate(s: unknown): number | null {
  if (typeof s !== 'string' || !DATE.test(s)) return null;
  const ms = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === s ? ms : null;
}

function checkReviewBy(where: string, value: unknown, todayMs: number, err: Err): void {
  const d = parseDate(value);
  if (d === null) return err(where, `reviewBy "${text(value)}" is not a valid YYYY-MM-DD date`);
  if (d < todayMs) err(where, `reviewBy ${text(value)} has expired: renew with evidence or delete`);
  else if ((d - todayMs) / dayMs > MAX_REVIEW_DAYS) err(where, `reviewBy ${text(value)} is more than ${MAX_REVIEW_DAYS} days out`);
}

export type Frontmatter = { readonly data: Record<string, string>; readonly bodyStart: number } | { readonly error: string } | null;

export function parseFrontmatter(src: string): Frontmatter {
  const lines = src.split('\n');
  if (lines[0] !== '---') return null;
  const end = lines.indexOf('---', 1);
  if (end < 0) return null;
  const data: Record<string, string> = {};
  for (const line of lines.slice(1, end)) {
    if (!line.trim()) continue;
    const m = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (!m) return { error: `unparsable frontmatter line: ${line}` };
    const key = m[1] ?? '';
    let v = (m[2] ?? '').trim();
    if (/^".*"$/.test(v) || /^'.*'$/.test(v)) v = v.slice(1, -1);
    if (key in data) return { error: `duplicate key ${key}` };
    data[key] = v;
  }
  return { data, bodyStart: end + 1 };
}

const proseOf = (src: string): string => src.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');

/** The frontmatter description's UTF-8 bytes (0 when the skill has none). */
function descriptionBytes(root: string, name: string): number {
  const abs = join(root, 'skills', name, 'SKILL.md');
  const fm = existsSync(abs) ? parseFrontmatter(readFileSync(abs, 'utf8')) : null;
  return fm && 'data' in fm ? Buffer.byteLength(fm.data['description'] ?? '', 'utf8') : 0;
}

/** The Turn-0 payload: each instruction file and the summed skill descriptions, each under its byte ceiling. */
function checkTurn0(root: string, skills: readonly string[], err: Err): Turn0 {
  const instructionBytes: Record<string, number> = {};
  for (const f of TURN0_FILES) {
    const abs = join(root, f);
    if (!existsSync(abs)) continue;
    const n = statSync(abs).size;
    instructionBytes[f] = n;
    if (n > AGENTS_MD_MAX_BYTES) err(f, `${n} bytes, over the ${AGENTS_MD_MAX_BYTES}-byte Turn-0 budget: move detail into a gate, a skill or a doc`);
  }
  const total = skills.reduce((n, s) => n + descriptionBytes(root, s), 0);
  if (total > DESCRIPTIONS_MAX_BYTES) err('skills', `skill descriptions total ${total} bytes, over the ${DESCRIPTIONS_MAX_BYTES}-byte Turn-0 budget`);
  return { instructionBytes, descriptionBytes: total };
}

export const fleetPaths = (src: string): string[] => Array.from(src.matchAll(/\$FLEET\/([\w./-]+)/g), m => m[1] ?? '');

function checkSkill(root: string, name: string, todayMs: number, err: Err, cmd = commandContext(root)): void {
  const file = join('skills', name, 'SKILL.md');
  const abs = join(root, file);
  if (!existsSync(abs)) return err(file, 'missing');
  const src = readFileSync(abs, 'utf8');
  const lines = src.endsWith('\n') ? src.slice(0, -1).split('\n') : src.split('\n');
  if (lines.length > MAX_LINES) err(file, `${lines.length} lines, over the ${MAX_LINES}-line budget`);
  const fm = parseFrontmatter(src);
  if (!fm) return err(file, 'no YAML frontmatter (--- ... ---) at line 1');
  if ('error' in fm) return err(file, fm.error);
  const { data } = fm, dmi = data['disable-model-invocation'];
  for (const k of FRONT_KEYS) if (!isStr(data[k])) err(file, `frontmatter missing ${k}`);
  for (const k of Object.keys(data)) if (!ALLOWED_KEYS.has(k)) err(file, `frontmatter key ${k} not allowed (only ${[...ALLOWED_KEYS].join(', ')})`);
  if (dmi !== undefined && !BOOL_TEXT.has(dmi)) err(file, `disable-model-invocation "${dmi}" must be true or false`);
  const fname = data['name'];
  if (isStr(fname) && fname !== name) err(file, `name "${fname}" does not match folder "${name}"`);
  if (isStr(fname) && (!SLUG.test(fname) || fname.length > 64)) err(file, 'name must be kebab-case, <= 64 chars');
  const desc = data['description'];
  if (isStr(desc) && (desc.length < 40 || desc.length > 1024)) err(file, 'description must be 40-1024 chars');
  if (data['reviewBy'] !== undefined) checkReviewBy(file, data['reviewBy'], todayMs, err);
  const blocks = [...src.matchAll(/```(sh|bash)\n([\s\S]*?)```/g)];
  const cmds = blocks.flatMap((b) => (b[2] ?? '').split('\n')).filter((l) => l.trim() && !l.trim().startsWith('#'));
  if (cmds.length === 0) err(file, 'no runnable command: needs a ```sh or ```bash block with at least one command');
  for (const target of fleetPaths(src)) {
    if (!existsSync(join(root, target))) err(file, `names $FLEET/${target}, which does not exist`);
  }
  for (const f of skillCommandFindings(src, { ...cmd, skillDir: join('skills', name) })) err(file, f);
  const prose = proseOf(src.split('\n').slice(fm.bodyStart).join('\n'));
  for (const rx of BANNED) { const m = rx.exec(prose); if (m) err(file, `banned hype/filler wording "${m[0]}"`); }
  if (/!(?!\[)/.test(prose)) err(file, 'exclamation mark in prose');
  checkSkillManifest(root, name, readFileSync(abs), err);
}

const portable = (rel: string): boolean => !rel.startsWith('/') && !rel.includes('\\') && !/^[A-Za-z]:/.test(rel)
  && rel.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');

// skill.json is what route-check reads in a consumer repo; a stale sha or a dangling gate here ships a lie downstream.
function checkSkillManifest(root: string, name: string, skillBytes: Buffer, err: Err): void {
  const file = join('skills', name, 'skill.json');
  const abs = join(root, file);
  if (!existsSync(abs) || lstatSync(abs).isSymbolicLink() || !lstatSync(abs).isFile()) return err(file, 'missing (needs schema, machineGate, skillSha256)');
  const parsed = parseStrictJson(readFileSync(abs, 'utf8'));
  if (!parsed.ok || !isRecord(parsed.value)) return err(file, 'not a JSON object');
  const m = parsed.value;
  for (const k of Object.keys(m)) if (!MANIFEST_KEYS.includes(k)) err(file, `key ${k} not allowed (only ${MANIFEST_KEYS.join(', ')})`);
  if (m['schema'] !== SKILL_EVAL_SCHEMA) err(file, `schema must be "${SKILL_EVAL_SCHEMA}"`);
  const gate = m['machineGate'];
  if (typeof gate !== 'string' || !portable(gate) || !GATE_EXT.test(gate)) err(file, 'machineGate must be a repo-relative script path');
  else if (!existsSync(join(root, gate)) || !statSync(join(root, gate)).isFile()) err(file, `machineGate $FLEET/${gate} does not exist`);
  if ('audience' in m && m['audience'] !== 'bedrock') err(file, 'audience must be "bedrock" when present (Bedrock-only skills are never synced to clients)');
  const when = m['when'];
  if ('when' in m && (typeof when !== 'string' || !/^[a-z][^\n]*\.$/.test(when) || Buffer.byteLength(when) > WHEN_MAX_BYTES)) {
    err(file, `when must be one line of at most ${WHEN_MAX_BYTES} bytes, lower case, ending with a full stop (it goes in a repo's AGENTS.md)`);
  }
  if ('when' in m && 'audience' in m) err(file, 'when offers the skill to other repos, so audience must be absent');
  const want = sha256(skillBytes);
  if (m['skillSha256'] !== want) err(file, `skillSha256 ${text(m['skillSha256'])} does not match SKILL.md (${want}): stale or tampered`);
}

function readJson(root: string, rel: string, err: Err): unknown {
  const abs = join(root, rel);
  if (!existsSync(abs)) { err(rel, 'missing'); return null; }
  try { return readJsonFile(abs); } catch (e) { err(rel, `invalid JSON: ${msg(e)}`); return null; }
}

function uniqueIds(rel: string, list: readonly unknown[], rx: RegExp, err: Err): Set<string> {
  const seen = new Set<string>();
  for (const [i, x] of list.entries()) {
    const id = rec(x)['id'];
    if (!isRecord(x) || !isStr(id) || !rx.test(id)) { err(rel, `entry ${i} has a bad id (${text(id)})`); continue; }
    if (seen.has(id)) err(rel, `duplicate id ${id}`);
    seen.add(id);
  }
  return seen;
}

const subset = (list: unknown, set: ReadonlySet<string>): boolean => Array.isArray(list) && (list as unknown[]).every((v) => typeof v === 'string' && set.has(v));
const nonEmptySubset = (list: unknown, set: ReadonlySet<string>): boolean => subset(list, set) && arr(list).length > 0;

function checkSources(src: Rec, todayMs: number, err: Err): Ids {
  const rel = 'corpus/SOURCES.json';
  if (src['schema'] !== 'siso-sources/1') err(rel, 'schema must be "siso-sources/1"');
  checkReviewBy(rel, src['reviewBy'], todayMs, err);
  const b = arr(src['bottlenecks']);
  const bids = new Set(b.map((x) => rec(x)['id']).filter(isStr));
  if (b.length !== 10 || !BIDS.every((id) => bids.has(id))) err(rel, 'bottlenecks must be exactly B01..B10');
  for (const x of b) if (!isStr(rec(x)['name']) || !isStr(rec(x)['floor'])) err(rel, `bottleneck ${text(rec(x)['id'])} needs name and floor`);
  const labs = arr(src['labs']);
  for (const l of labs) {
    const r = rec(l);
    if (!isStr(r['id']) || !isStr(r['name']) || !text(r['url'] ?? '').startsWith('https://')) err(rel, `lab ${text(r['id'])} needs id, name, https url`);
  }
  if (labs.length === 0) err(rel, 'labs must be a non-empty array');
  if (!Array.isArray(src['sources'])) err(rel, 'sources must be an array');
  const sources = arr(src['sources']);
  const sids = uniqueIds(rel, sources, /^S\d{2,3}$/, err);
  for (const x of sources) {
    const s = rec(x);
    const id = text(s['id']);
    if (!isStr(s['title']) || !isStr(s['ref']) || !isStr(s['claim'])) err(rel, `${id} needs title, ref, claim`);
    if (!['paper', 'repo', 'post', 'talk', 'internal'].includes(text(s['kind']))) err(rel, `${id} kind "${text(s['kind'])}" invalid`);
    if (!['measured', 'claimed', 'estimate'].includes(text(s['evidence']))) err(rel, `${id} evidence "${text(s['evidence'])}" invalid`);
    if (!['adopted', 'candidate', 'rejected', 'failed'].includes(text(s['status']))) err(rel, `${id} status "${text(s['status'])}" invalid`);
    if (!nonEmptySubset(s['bottlenecks'], bids)) err(rel, `${id} bottlenecks must be non-empty B01..B10`);
  }
  for (const x of arr(src['retiredClaims'])) {
    const r = rec(x);
    if (!isStr(r['id']) || !isStr(r['wrong']) || !isStr(r['truth']) || !(typeof r['source'] === 'string' && sids.has(r['source']))) {
      err(rel, `retired claim ${text(r['id'])} needs id, wrong, truth and a known source`);
    } else {
      try { RegExp(r['wrong'], 'i'); } catch (e) { err(rel, `retired claim ${r['id']}: bad regex (${msg(e)})`); }
    }
  }
  const f = arr(src['failedExperiments']);
  if (f.length !== FAILED_COUNT) err(rel, `failedExperiments must list all ${FAILED_COUNT}, found ${f.length}`);
  const fids = uniqueIds(rel, f, /^F\d{2}$/, err);
  for (const x of f) if (!isStr(rec(x)['title']) || !isStr(rec(x)['lesson'])) err(rel, `${text(rec(x)['id'])} needs title and lesson`);
  return { bids, sids, fids };
}

function checkPeople(pg: Rec, ids: Ids, todayMs: number, err: Err): void {
  const rel = 'corpus/PEOPLE-GRAPH.json';
  if (pg['schema'] !== 'siso-people-graph/1') err(rel, 'schema must be "siso-people-graph/1"');
  checkReviewBy(rel, pg['reviewBy'], todayMs, err);
  if (!Array.isArray(pg['people'])) err(rel, 'people must be an array');
  const people = arr(pg['people']);
  const pids = uniqueIds(rel, people, SLUG, err);
  for (const id of REQUIRED_PEOPLE) if (!pids.has(id)) err(rel, `required person ${id} missing`);
  for (const x of people) {
    const p = rec(x);
    const id = text(p['id']);
    if (!isStr(p['name'])) err(rel, `${id} needs name`);
    const h = rec(p['handles']);
    const handlesOk = isRecord(p['handles']) && ['x', 'github'].every((k) => h[k] === null || isStr(h[k]));
    if (!handlesOk) err(rel, `${id} handles must have x and github (string or null)`);
    if (!Array.isArray(p['orgs']) || !arr(p['orgs']).every(isStr)) err(rel, `${id} orgs must be strings`);
    const ideas = arr(p['coreIdeas']);
    if (ideas.length === 0 || !ideas.every(isStr)) err(rel, `${id} needs coreIdeas`);
    if (!subset(p['sources'], ids.sids)) err(rel, `${id} names a source not in SOURCES.json`);
    if (!nonEmptySubset(p['bottlenecks'], ids.bids)) err(rel, `${id} bottlenecks must be non-empty B01..B10`);
    if (typeof p['handleVerified'] !== 'boolean') err(rel, `${id} handleVerified must be boolean`);
    if (p['handleVerified'] === true && parseDate(p['verifiedOn']) === null) err(rel, `${id} verified without a verifiedOn date`);
  }
}

/** The case-insensitive regex, or null when the source is not a valid pattern (any other error propagates). */
function regexOrNull(source: string): RegExp | null {
  try {
    return new RegExp(source, 'i');
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

// A correction is a check: a retired wording may not come back in any skill or corpus text.
function checkRetiredClaims(root: string, src: Rec, pg: Rec | null, skills: readonly string[], err: Err): void {
  const texts: [string, string][] = [];
  for (const name of skills) {
    const abs = join(root, 'skills', name, 'SKILL.md');
    if (existsSync(abs)) texts.push([join('skills', name, 'SKILL.md'), readFileSync(abs, 'utf8')]);
  }
  for (const s of arr(src['sources'])) texts.push([`corpus/SOURCES.json ${text(rec(s)['id'])}`, `${text(rec(s)['title'])}\n${text(rec(s)['claim'])}`]);
  for (const p of arr(pg?.['people'])) texts.push([`corpus/PEOPLE-GRAPH.json ${text(rec(p)['id'])}`, arr(rec(p)['coreIdeas']).map(text).join('\n')]);
  for (const x of arr(src['retiredClaims'])) {
    const r = rec(x);
    const rx = regexOrNull(text(r['wrong'])); // a bad regex is already reported by checkSources
    if (rx === null) continue;
    for (const [where, body] of texts) { const m = rx.exec(body); if (m) err(where, `repeats retired claim ${text(r['id'])} ("${m[0]}"): ${text(r['truth'])}`); }
  }
}

export function verify(root: string, opts: { today?: string } = {}): Result {
  const fleet = verifySkillsAndCorpus(root, opts);
  const radar = radarFindings(root).map(message => ({ file: RADAR_DIR, message }));
  return { ...fleet, ok: fleet.ok && radar.length === 0, errors: [...fleet.errors, ...radar] };
}

export function verifySkillsAndCorpus(root: string, opts: { today?: string } = {}): Result {
  const todayStr = opts.today ?? new Date().toISOString().slice(0, 10);
  const todayMs = parseDate(todayStr);
  if (todayMs === null) throw new Error(`bad --today ${todayStr}`);
  const errors: Finding[] = [];
  const err: Err = (file, message) => { errors.push({ file, message }); };
  const skillsDir = join(root, 'skills');
  const found = existsSync(skillsDir) ? readdirSync(skillsDir).filter((d) => statSync(join(skillsDir, d)).isDirectory()) : [];
  for (const name of EXPECTED_SKILLS) if (!found.includes(name)) err(`skills/${name}`, 'expected skill missing');
  const cmd = commandContext(root);
  for (const name of found) checkSkill(root, name, todayMs, err, cmd);
  const srcRaw = readJson(root, 'corpus/SOURCES.json', err);
  const pgRaw = readJson(root, 'corpus/PEOPLE-GRAPH.json', err);
  const src = isRecord(srcRaw) ? srcRaw : null;
  const pg = isRecord(pgRaw) ? pgRaw : null;
  const ids = src ? checkSources(src, todayMs, err) : null;
  if (pg && ids) checkPeople(pg, ids, todayMs, err);
  if (src && ids) checkRetiredClaims(root, src, pg, found, err);
  const turn0 = checkTurn0(root, found, err);
  return { ok: errors.length === 0, today: todayStr, skills: found.length, turn0, errors };
}

function main(): void {
  const args = process.argv.slice(2);
  let root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  let today: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--today') today = args[++i];
    else if (a === '--json') json = true;
    else if (a.startsWith('-')) { process.stderr.write(`verify-skills: unknown flag ${a}\n`); process.exit(2); }
    else root = resolve(a);
  }
  let r: Result;
  try { r = verify(root, today === undefined ? {} : { today }); } catch (e) { process.stderr.write(`verify-skills: ${msg(e)}\n`); process.exit(2); }
  if (json) process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
  else if (r.ok) {
    const md = Object.entries(r.turn0.instructionBytes).map(([f, n]) => `${f} ${n}/${AGENTS_MD_MAX_BYTES} B`).join(', ');
    process.stdout.write(`PASS verify-skills: ${r.skills} skills, corpus and radar valid (today ${r.today})\n`);
    process.stdout.write(`  turn-0: ${md || 'no AGENTS.md'}; descriptions ${r.turn0.descriptionBytes}/${DESCRIPTIONS_MAX_BYTES} B\n`);
  }
  else for (const e of r.errors) process.stdout.write(`${e.file}: ${e.message}\n`);
  process.exit(r.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
