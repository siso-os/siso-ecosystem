// siso-scar-promote: which scars of a repo should become Bedrock guards, and the files for it.
//   --repo <dir>        the repo whose SCARS.json is read (.)
//   --bedrock <dir>     the Bedrock checkout whose rules and primitives count as guards (the one this command is in)
//   --check             exit 1 while a scar waits to be promoted
//   --own <prefix>      a folder that is this product's own business, not any app's (repeat it). Also `own` in SCARS.json.
//   --json              the rows as JSON
//   --out <dir>         write rules/, rule-tests/ and scars/ for every scar whose class has a rule. Each rule is proved with ast-grep
//                       on its own examples first, and nothing that exists is written over.
//   --lessons <dir>     write <class>.json for every scar that brings its own rule (`universalRule`), as the shared check reads it. Each is proved
//                       on its own examples, and refused when it holds a private name or the row's own words or code.
//   --graduate <file>   verify a lesson JSON across --corpus repo(s) and graduate it from `warn` to `block` when falsePositives === 0
//   --corpus <dir>      repository directory scanned by --graduate (repeat for multiple repos)
//   --verified-at <day> ISO YYYY-MM-DD date recorded on graduation (default: UTC today)
//   --true-positives N  number of corpus hits manually verified as real bugs (default: 0; any extra hit counts as a false positive)
//   --deny <name>       one more private name (repeat it): the client's own, say
//   --deny-file <file>  the private names (or $SISO_OSS_DENY_FILE); --out and --lessons need one
// Exit 0 done, 1 something waits or was refused, 2 wrong use.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { generateScarRule } from '../compound/scar-to-rule.api.ts';
import { isRecord, parseJson, writeFileWhole } from '../contract/contract.api.ts';
import { parseLesson } from '../gates/index.ts';
import { PRIMITIVES } from './classes.ts';
import { readDenyList } from './fence.ts';
import { evaluateLessonCorpus, graduateLesson, lessonFromScar } from './lessons.ts';
import { scaffoldAstGrepRule, type Scaffold } from './scaffold.ts';
import { scanScarsForPromotion, type Bedrock, type ScarRow } from './scan.ts';

export interface PromoteIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
}

const ROOT = resolve(import.meta.dirname, '../..');
function readRuleIds(dir: string, ext = '.yml'): readonly string[] {
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(ext)).map((f) => f.slice(0, -ext.length)) : [];
}
function readBedrock(root: string): Bedrock {
  return {
    ruleIds: [...new Set([
      ...readRuleIds(join(root, 'packages/lint/ast-grep/rules')),
      ...readRuleIds(join(root, 'packages/lint/ast-grep/opt-in/rules')),
      ...readRuleIds(join(root, 'packages/gates/lessons'), '.json'),
    ])].toSorted(),
    primitives: PRIMITIVES.filter((p) => existsSync(join(root, p.module))),
  };
}

/** Runs the rule on its own examples; null when it catches each bad one and no good one. */
function unproved(s: Scaffold, path: string): string | null {
  const dir = mkdtempSync(join(tmpdir(), 'scar-promote-'));
  try {
    const r = generateScarRule({
      id: s.ruleId, language: 'ts', pattern: s.rule.pattern, message: s.rule.message, badCode: s.rule.bad, goodCode: s.rule.good, outDir: dir,
      envPath: [join(ROOT, 'node_modules/.bin'), path].join(delimiter),
    });
    return r.verified ? null : r.detail ?? 'ast-grep did not prove it';
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function emit(rows: readonly ScarRow[], outDir: string, denyTerms: readonly string[], io: PromoteIo): number {
  const classes = [...new Set(rows.filter((r) => r.verdict === 'promote' && r.hasRule && !r.bringsRule).flatMap((r) => r.universalClass ?? []))].toSorted();
  let refused = 0;
  for (const universalClass of classes) {
    const made = scaffoldAstGrepRule({ universalClass, denyTerms });
    const taken = made.ok ? made.value.files.map((f) => join(outDir, f.path)).filter((f) => existsSync(f)) : [];
    const no = !made.ok ? made.error : taken.length > 0 ? `it is there already: ${taken.join(', ')}` : unproved(made.value, io.env['PATH'] ?? '');
    if (no !== null) { refused++; io.err(`${universalClass}: not written, ${no}`); }
    if (no !== null || !made.ok) continue;
    for (const f of made.value.files) { writeFileWhole(join(outDir, f.path), f.text); io.out(`wrote ${join(outDir, f.path)}`); }
  }
  return refused;
}

interface Handed { readonly id: string; readonly universalClass: string; readonly file: string | null; readonly why: string }
/** One file per class. The rows are in the order of `scars`, so a row is found by its place: two may have the same id. */
function handIn(rows: readonly ScarRow[], scars: unknown, dir: string, denyTerms: readonly string[]): readonly Handed[] {
  const list = isRecord(scars) ? scars['scars'] : scars, raw: readonly unknown[] = Array.isArray(list) ? list : [];
  return rows.flatMap((r, i) => {
    const scar = raw[i];
    if (r.verdict !== 'promote' || !r.bringsRule || !isRecord(scar)) return [];
    const made = lessonFromScar(scar, denyTerms), file = join(dir, `${r.universalClass ?? ''}.json`);
    const why = !made.ok ? made.error : existsSync(file) ? 'a lesson of this class is there already' : '';
    if (made.ok && why === '') writeFileWhole(file, made.value.text);
    return [{ id: r.id, universalClass: r.universalClass ?? '', file: why === '' ? file : null, why }];
  });
}

const CORPUS_SKIP_DIR = new Set(['.git', 'node_modules', '.out', 'dist', 'build', 'coverage', 'scratch', 'worktrees', '.next', 'target']);
const CORPUS_CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

function collectCorpusFiles(root: string, prefix: string, out: Map<string, string>, dir = ''): void {
  for (const item of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (CORPUS_SKIP_DIR.has(item.name)) continue;
    const rel = dir === '' ? item.name : `${dir}/${item.name}`;
    if (item.isDirectory()) collectCorpusFiles(root, prefix, out, rel);
    else if (item.isFile() && CORPUS_CODE.test(item.name)) out.set(`${prefix}/${rel}`, readFileSync(join(root, rel), 'utf8'));
  }
}

function runGraduate(
  lessonFile: string,
  corpora: readonly string[],
  verifiedAt: string,
  truePositives: number,
  jsonMode: boolean,
  io: PromoteIo,
): 0 | 1 | 2 {
  if (corpora.length === 0) { io.err('--graduate requires at least one --corpus <dir>'); return 2; }
  if (!Number.isSafeInteger(truePositives) || truePositives < 0) { io.err('--true-positives must be a non-negative integer'); return 2; }
  const fullPath = resolve(lessonFile);
  if (!fullPath.endsWith('.json')) { io.err('--graduate expects a <class>.json lesson file'); return 2; }
  const id = basename(fullPath, '.json');
  let parsedLesson;
  try {
    parsedLesson = parseLesson(id, parseJson(readFileSync(fullPath, 'utf8')));
  } catch (e) { io.err(e instanceof Error ? e.message : String(e)); return 2; }
  if (!parsedLesson.ok) { io.err(`${id}: ${parsedLesson.error}`); return 1; }
  const files = new Map<string, string>();
  try {
    for (const [i, dir] of corpora.entries()) collectCorpusFiles(resolve(dir), `repo${i}`, files);
  } catch (e) { io.err(e instanceof Error ? e.message : String(e)); return 2; }
  const evalRes = evaluateLessonCorpus(parsedLesson.value, files);
  const falsePositives = Math.max(0, evalRes.hits.length - truePositives);
  const effectiveTruePositives = Math.min(truePositives, evalRes.hits.length);
  const grad = graduateLesson(parsedLesson.value, {
    verifiedAt,
    filesScanned: evalRes.filesScanned,
    reposScanned: corpora.length,
    falsePositives,
    truePositives: effectiveTruePositives,
  });
  if (!grad.ok) {
    if (jsonMode) {
      io.out(JSON.stringify({
        schema: 'siso.scar-graduate/1', id, ok: false, filesScanned: evalRes.filesScanned,
        reposScanned: corpora.length, hits: evalRes.hits.length, falsePositives, error: grad.error,
      }, null, 2));
    } else {
      for (const h of evalRes.hits.slice(0, 10)) io.err(`  hit ${h.file} @${h.from}`);
      io.err(`${id}: graduation refused, ${grad.error}`);
    }
    return 1;
  }
  writeFileWhole(fullPath, grad.value.text);
  if (jsonMode) {
    io.out(JSON.stringify({
      schema: 'siso.scar-graduate/1', id, ok: true, enforcement: 'block',
      filesScanned: evalRes.filesScanned, reposScanned: corpora.length, falsePositives: 0, truePositives: effectiveTruePositives,
    }, null, 2));
  } else {
    io.out(`graduated ${id} to block (${evalRes.filesScanned} files across ${corpora.length} repo(s), 0 false positives)`);
  }
  return 0;
}

export function runScarPromote(argv: readonly string[], io: PromoteIo): 0 | 1 | 2 {
  let v;
  try {
    v = parseArgs({ args: [...argv], options: {
      repo: { type: 'string', default: '.' }, bedrock: { type: 'string', default: ROOT },
      check: { type: 'boolean', default: false }, json: { type: 'boolean', default: false },
      out: { type: 'string' }, lessons: { type: 'string' }, 'deny-file': { type: 'string' },
      deny: { type: 'string', multiple: true, default: [] }, own: { type: 'string', multiple: true, default: [] },
      graduate: { type: 'string' }, corpus: { type: 'string', multiple: true, default: [] },
      'verified-at': { type: 'string' }, 'true-positives': { type: 'string', default: '0' },
    } }).values;
  } catch (e) { io.err(e instanceof Error ? e.message : String(e)); return 2; }
  if (v.graduate !== undefined) {
    const day = v['verified-at'] ?? new Date().toISOString().slice(0, 10);
    const tp = Number(v['true-positives']);
    return runGraduate(v.graduate, v.corpus, day, tp, v.json, io);
  }
  const denyFile = v['deny-file'] ?? io.env['SISO_OSS_DENY_FILE'];
  const writes = v.out !== undefined || v.lessons !== undefined;
  if (writes && !denyFile) { io.err('--out or --lessons needs --deny-file (or $SISO_OSS_DENY_FILE): the names that must not get out'); return 2; }
  let scars: unknown, denyTerms: string[], bedrock: Bedrock;
  try {
    scars = parseJson(readFileSync(join(resolve(v.repo), 'SCARS.json'), 'utf8'));
    denyTerms = writes && denyFile ? [...readDenyList(readFileSync(denyFile, 'utf8')), ...v.deny] : [];
    bedrock = readBedrock(resolve(v.bedrock));
  } catch (e) { io.err(e instanceof Error ? e.message : String(e)); return 2; }
  const scan = scanScarsForPromotion(scars, bedrock, v.own);
  if (!scan.ok) { io.err(scan.error); return 2; }
  const rows = scan.value, waiting = rows.filter((r) => r.verdict === 'promote').length;
  const candidates = rows.filter((r) => r.verdict === 'candidate').length;
  const handed = v.lessons === undefined ? undefined : handIn(rows, scars, resolve(v.lessons), denyTerms);
  if (v.json) io.out(JSON.stringify({ schema: 'siso.scar-promote/1', scars: rows, lessons: handed }, null, 2));
  else {
    for (const r of rows) if (r.verdict !== 'guarded' && r.verdict !== 'minor') io.out(`${r.verdict.padEnd(9)} ${r.id}  ${r.why}`);
    const guarded = rows.filter((r) => r.verdict === 'guarded').length, more = candidates > 0 ? `, ${candidates} candidates` : '';
    io.out(`${rows.length} scars, ${guarded} guarded, ${waiting} to promote${more}`);
  }
  for (const h of v.json ? [] : handed ?? []) {
    if (h.file === null) io.err(`${h.universalClass}: not written, ${h.why}`);
    else io.out(`wrote ${h.file}`);
  }
  const refused = (v.out === undefined ? 0 : emit(rows, resolve(v.out), denyTerms, io)) + (handed ?? []).filter((h) => h.file === null).length;
  return refused > 0 || (v.check && waiting > 0) ? 1 : 0;
}
