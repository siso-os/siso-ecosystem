#!/usr/bin/env node
// node packages/gates/bin/siso-gates.ts [check] [--repo DIR] [--config FILE] [--baseline FILE.json|DIR]
//   [--write-baseline | --init-baseline] [--only gate,gate] [--json] [--today YYYY-MM-DD] [--fail-below T0..T3] [--no-v2]
//   [--tree SHA --out FILE.json]: also writes the audit receipt the next-work router reads (tier, hard, soft findings).
//   [--record-events]: append gate outcomes to .siso/rule-events.jsonl (also SISO_RULE_EVENTS=1).
// Exit 0: no error finding beyond the baseline (and the tier is at or above --fail-below). 1: a new finding, a baseline
// that would grow, or a tier below the floor. 2: bad usage. `--root` is an alias of `--repo`.
// The tier is a grade, not the regression check (audit G2): error findings a --baseline holds still count, as
// baselinedHard, so a tree drowning in baselined debt prints T1 or T0, never T3, and fails a --fail-below T3 floor.
// The regression check alone is the run without --fail-below: its exit is still 0 while no baselined count grows.
// After the eight v1 gates the v2 rules run (packages/gates/v2: the bypass families, layers.json order, import cycles,
// unused exports, tracked-but-ignored files, LIVE host literals, unsourced numbers in every doc, siso-exempt budget);
// their findings count in the same tier. --no-v2 (or --only without v2) runs the v1 gates alone.
// Old findings of a moved-in folder (gates.held.json, packages/gates/held.ts) are taken out first and counted beside the tier.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig, loadRepoConfig } from '../config.ts';
import type { EngineConfig } from '../config.ts';
import { compare, loadBaseline, writeBaseline } from '../baseline.ts';
import { check, type CheckResult } from '../engine.ts';
import { isRecord } from '../../contract/contract.api.ts';
import { NoEngine } from '../../scan/scan.api.ts';
import { applyHeld } from '../held.ts';
import { readArrived } from '../arrived.ts';
import { readLaid } from '../laid.ts';
import { lintRatchetMain } from '../lint-ratchet.ts';
import { logicalLocMain } from '../gates/logical-loc.ts';
import { opsWiringMain } from '../gates/ops-wiring-guard.ts';
import { wildcardBarrelMain } from '../gates/wildcard-barrel-gate.ts';
import { formatText, toJson } from '../report.ts';
import { isTier, tierBelow, trustTier } from '../tier.ts';
import { runV2, type V2Result } from '../v2/engine.ts';
import { together } from '../v2/file-pass.ts';
import { appendRuleEvents } from '../v2/rule-events.ts';
import { formatFinding as formatV2, type Finding as V2Finding } from '../v2/types.ts';

const USAGE = 'usage: siso-gates.ts [check] [--repo DIR] [--config FILE] [--baseline PATH] [--write-baseline|--init-baseline] '
  + '[--only a,b] [--json] [--fail-below T3] [--changed [--base REF]] [--tree SHA --out FILE] [--record-events] [--no-v2] [--] [FILE ...]\n'
  + '       siso-gates.ts --lint-ratchet ... | --logical-loc ... | --ops-wiring ... | --wildcard-barrels ...\n';

function changedFilesOf(root: string, base: string): string[] {
  const git = (args: string[]) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const list = (args: string[]): string[] => {
    const r = git(args);
    if (r.status !== 0) throw new Error(r.stderr.trim() || 'git could not list changed paths');
    return r.stdout.split('\0').filter(Boolean);
  };
  const unborn = base === 'HEAD' && git(['rev-parse', '--verify', 'HEAD']).status !== 0;
  const tracked = unborn ? list(['ls-files', '-z']) : list(['diff', '--name-only', '-z', '--end-of-options', base, '--']);
  return [...tracked, ...list(['ls-files', '-o', '-z', '--exclude-standard'])];
}

/** What arrived from a release here, and what both engines say about that release as published (packages/gates/arrived.ts). */
async function cameFrom(root: string, config: EngineConfig, today: string, withV2: boolean) {
  const arrived = readArrived(root, { toolRoot: fileURLToPath(new URL('../../../', import.meta.url)) }), laid = arrived.lay();
  if (!laid) return { arrived, done: () => undefined };
  const v1 = await check(laid.dir, config, { today });
  const v2 = withV2 ? (await runV2({ repo: laid.dir, today, v1: false, recordRuleEvents: false })).findings : [];
  return { arrived, done: laid.done, base: { dir: laid.dir, findings: [...v1.findings, ...v2] } };
}
type Came = Awaited<ReturnType<typeof cameFrom>>;

/** The findings on files a generator laid and the moved-in folders' held ones, out of both engines' results. */
function takeHeld(root: string, checked: CheckResult, v2: readonly V2Finding[], part: boolean, came: Came) {
  // siso-gates does not run the kit's own ast-grep rules, and a scoped run does not measure the whole repo.
  const laid = readLaid(root), mine = laid.split([...checked.findings, ...v2]), laidLine = laid.line(mine.out);
  const { own, out } = came.arrived.split(mine.own, came.base), arrivedLine = came.arrived.line(out);
  const held = applyHeld(root, own, { sees: (rule) => !rule.startsWith('ast-grep/'), part });
  const old = { ...held, problems: [...laid.problems, ...came.arrived.problems, ...held.problems],
    lines: [...held.lines, ...[laidLine, arrivedLine].filter(Boolean)] };
  const open = new Set<unknown>(old.findings), regressions = checked.comparison.regressions.filter((f) => open.has(f));
  const r: CheckResult = { ...checked, findings: checked.findings.filter((f) => open.has(f)), comparison: { ...checked.comparison, regressions },
    exitCode: checked.write ? checked.exitCode : regressions.length ? 1 : 0 };
  return { r, old, v2Raw: v2.filter((f) => open.has(f)), heldCount: old.held ? { held: old.held } : {} };
}

/** Who read the files, in one line. A file that had to go to ast-grep is the slow way back, so it is said in capitals. */
function whoRead(result: Pick<V2Result, 'read'> | null | undefined): string {
  if (!result) return '';
  const { read } = result;
  const slow = read.astGrep ? `SLOW: ${read.astGrep} went to ast-grep` : 'none went to ast-grep';
  return `one-pass engine: read ${read.engine} file(s), any other is as an earlier run read it; ${slow}; oxlint read ${read.oxlint}\n`;
}

export async function main(argv: readonly string[]): Promise<number> {
  if (argv[0] === '--lint-ratchet' || argv[0] === 'lint-ratchet') return lintRatchetMain(argv.slice(1));
  if (argv[0] === '--logical-loc' || argv[0] === 'logical-loc') return logicalLocMain(argv.slice(1));
  if (argv[0] === '--ops-wiring' || argv[0] === 'ops-wiring') return opsWiringMain(argv.slice(1));
  if (argv[0] === '--wildcard-barrels' || argv[0] === 'wildcard-barrels') return wildcardBarrelMain(argv.slice(1));
  return runCheck(argv);
}

async function runCheck(argv: readonly string[]): Promise<number> {
  const rest = argv[0] === 'check' ? argv.slice(1) : argv;
  const separator = rest.indexOf('--');
  const flags = separator < 0 ? rest : rest.slice(0, separator);
  const positional = separator < 0 ? [] : rest.slice(separator + 1);
  // An unknown flag is a usage error (exit 2), never a silently weaker run.
  const VALUED = new Set(['--repo', '--root', '--config', '--baseline', '--only', '--today', '--fail-below', '--base', '--tree', '--out']);
  const BARE = new Set(['--write-baseline', '--init-baseline', '--json', '--no-v2', '--changed', '--record-events']);
  for (let i = 0; i < flags.length; i++) {
    const a = flags[i] ?? '';
    if (!a.startsWith('-')) { positional.push(a); continue; }
    if (VALUED.has(a)) {
      if (flags[i + 1] === undefined || flags[i + 1]?.startsWith('--')) { process.stderr.write(a + ' needs a value\n' + USAGE); return 2; }
      i++;
    }
    else if (!BARE.has(a)) { process.stderr.write(`unknown argument ${a}\n${USAGE}`); return 2; }
  }
  const opt = (name: string): string | undefined => {
    const i = flags.indexOf(name);
    return i >= 0 ? flags[i + 1] : undefined;
  };
  const root = resolve(opt('--repo') ?? opt('--root') ?? '.');
  const explicit = opt('--config');
  const configPath = explicit ?? (existsSync(join(root, 'gates.config.json')) ? join(root, 'gates.config.json') : null);
  const baseline = opt('--baseline');
  const only = opt('--only');
  const floor = opt('--fail-below');
  if (floor !== undefined && !isTier(floor)) { process.stderr.write(`--fail-below takes T0..T3, got ${floor}\n`); return 2; }
  const writeMode = flags.includes('--init-baseline') ? 'init' : flags.includes('--write-baseline') ? 'shrink' : undefined;
  if (writeMode && !baseline) { process.stderr.write('--write-baseline and --init-baseline need --baseline PATH\n'); return 2; }
  let config: EngineConfig;
  try {
    config = explicit === undefined ? loadRepoConfig(root, configPath) : loadConfig(configPath);
  } catch (e) {
    if (e instanceof ConfigError) { process.stderr.write(`${e.message}\n`); return 2; }
    throw e;
  }
  const today = opt('--today') ?? new Date().toISOString().slice(0, 10);
  const changedOnly = flags.includes('--changed') || positional.length > 0;
  let changed: Set<string> | null = null;
  if (changedOnly) {
    try {
      const names = [...positional, ...(flags.includes('--changed') ? changedFilesOf(root, opt('--base') ?? 'HEAD') : [])];
      changed = new Set<string>();
      for (const name of names) {
        const path = relative(root, resolve(root, name));
        if (!path || path === '..' || path.startsWith('../') || isAbsolute(path)) throw new Error('expected a file inside --repo');
        const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
        if (!stat && positional.includes(name)) throw new Error('file does not exist: ' + path);
        if (stat?.isDirectory()) throw new Error('expected a file: ' + path);
        if (stat?.isFile()) changed.add(path);
      }
    } catch (error) {
      process.stderr.write(String(error) + '\n');
      return 2;
    }
  }
  const selected = only?.split(',');
  // A tier floor, baseline write, or audit receipt requires the full repository evidence.
  const globalGate = selected?.some(g => ['slice-layout', 'migrations-forward', 'anchor-lock'].includes(g));
  const full = writeMode || floor || opt('--out') || globalGate;
  const paths = changed && !full ? { paths: changed } : {};
  const v2Base = baseline === undefined ? null : resolve(baseline);
  const withV2 = !flags.includes('--no-v2') && (writeMode === undefined || v2Base !== null)
    && (only === undefined || only.split(',').includes('v2'));
  const scoped = writeMode ? null : changed;
  const run = withV2 ? together() : null;
  const v1 = check(root, config, {
    today, ...paths, ...(run ? { read: run.read, listed: run.listed } : {}),
    ...(full && changed && !writeMode ? { reportPaths: changed } : {}),
    ...(baseline !== undefined ? { baseline: resolve(baseline) } : {}),
    ...(writeMode ? { writeBaseline: writeMode } : {}),
    ...(selected ? { only: selected.filter(g => g !== 'v2') } : {}),
  });
  if (run) void v1.then(run.none, run.none);
  const [checked, result] = await Promise.all([v1, run ? runV2({ repo: root, today, v1: false, together: run, recordRuleEvents: false, ...paths }) : null]);
  const v2All = result?.findings ?? [];
  const came = await cameFrom(root, config, today, withV2);
  const { r, v2Raw, old, heldCount } = takeHeld(root, checked, v2All, !withV2 || selected !== undefined || changed !== null, came);
  came.done();
  const v2 = [...(full && scoped ? v2Raw.filter(f => scoped.has(f.file)) : v2Raw), ...old.problems];
  // The CLI runs v1 separately. Record both engines once, after applying the reporting scope.
  if (flags.includes('--record-events') || process.env['SISO_RULE_EVENTS'] === '1') {
    const inScope = <T extends { readonly file: string }>(fs: readonly T[]): readonly T[] => (scoped ? fs.filter(f => scoped.has(f.file)) : fs);
    appendRuleEvents(root, today, [...checked.findings, ...inScope(v2All)], inScope(result?.suppressed ?? []));
  }
  // What is wrong with the held or the laid list stays out of the baseline: no other list may hold it.
  const v2Errors = v2.filter((f) => f.severity === 'error' && f.gate !== 'held' && f.gate !== 'laid');
  const v2Gates = v2Base === null ? [] : [...new Set([...v2Errors.map((f) => f.gate),
    ...Object.keys(loadBaseline(v2Base) ?? {}).filter((g) => g.startsWith('v2/'))])].toSorted();
  if (writeMode && v2Base !== null && withV2) {
    const w = writeBaseline(v2Base, v2Errors, v2Gates, writeMode);
    if (!w.written) {
      for (const line of w.refused) process.stderr.write(`baseline would grow: ${line}\n`);
      return 1;
    }
  }
  const v2Cmp = v2Base === null || writeMode ? null : compare(v2Errors, loadBaseline(v2Base), v2Gates);
  // compare() returns the same objects it was given, so keep v2's own Finding type (no `info` severity) by identity.
  const v2Regressed = new Set<unknown>(v2Cmp?.regressions ?? []);
  const v2New = writeMode && v2Base !== null ? [] : v2Cmp ? v2Errors.filter((f) => v2Regressed.has(f)) : v2Errors;
  const v2Baselined = v2Errors.length - v2New.length, v2Hard = [...v2New, ...old.problems];
  // Soft is `warn` only: `info` findings are advisory and never lower the Trust Tier.
  const v2Soft = v2.filter((f) => f.severity === 'warn');
  const v1Reg = r.comparison.regressions;
  const v1All = r.findings;
  const v1RegHard = v1Reg.filter((f) => f.severity === 'error').length;
  const hard = v1RegHard + v2Hard.length;
  const soft = v1All.filter((f) => f.severity === 'warn').length + v2Soft.length;
  const baselinedHard = Math.max(0, v1All.filter((f) => f.severity === 'error').length - v1RegHard) + v2Baselined;
  const { tier, reason } = trustTier({ files: scoped ? Math.max(1, scoped.size) : r.scan.files.length, hard, soft, baselinedHard });
  const belowFloor = floor !== undefined && isTier(floor) && tierBelow(tier, floor);
  const scope = scoped ? full ? 'selected-files-with-repository-checks' : 'file-local' : 'repository';
  const cwd = process.cwd();
  const out = opt('--out');
  if (out !== undefined) {
    const findings = r.findings.filter((f) => f.severity === 'warn')
      .map((f) => ({ severity: 'soft', rule: f.rule, file: f.file, line: f.line, module: f.file.split('/').slice(0, 2).join('/') }))
      .concat(v2Soft.map((f) => ({ severity: 'soft', rule: f.rule, file: f.file, line: f.line, module: f.file.split('/').slice(0, 2).join('/') })));
    const grown = [...v1Reg, ...v2Hard].map(f => `${f.rule}:${f.file}:${f.line}`);
    const receipt = { schema: 'siso.audit/1', scope, tree: opt('--tree') ?? '', tier, hard, soft, baselinedHard, ...heldCount,
      ratchet: { regressions: grown }, findings };
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(resolve(out), `${JSON.stringify(receipt, null, 1)}\n`);
  }
  if (flags.includes('--json')) {
    const json = toJson(r, cwd);
    const report = { ...(isRecord(json) ? json : {}), scope,
      filesScanned: r.scan.files.length, v2, tier, hard, soft, baselinedHard, ...heldCount };
    process.stdout.write(JSON.stringify(report, null, 1) + '\n');
  } else {
    if (scoped && !full) process.stdout.write('File-local checks (repository checks run on the full tree)\n');
    process.stdout.write(formatText(r, cwd) + '\n');
    if (withV2 || old.problems.length) {
      // Baselined v2 debt is counted, not printed: only what a run must fix (new errors) and the warnings are listed.
      for (const finding of v2Base === null ? v2 : [...v2Hard, ...v2Soft]) process.stdout.write(formatV2(finding) + '\n');
      const failed = v2Base === null ? v2.length > 0 : v2Hard.length > 0;
      const held = v2Baselined ? `, ${v2Baselined} baselined` : '';
      process.stdout.write(`${failed ? 'FAIL' : 'PASS'} v2: ${v2Hard.length} error(s)${held}, ${v2Soft.length} warning(s)\n`);
    }
    process.stdout.write(whoRead(result));
    for (const line of old.lines) process.stdout.write(`${line}\n`);
    const held = (baselinedHard ? `, ${baselinedHard} baselined hard` : '') + old.beside;
    const floorText = belowFloor ? `; below the floor ${floor}` : '';
    process.stdout.write(`Trust Tier ${tier}: ${hard} hard, ${soft} soft${held} (${reason})${floorText}\n`);
  }
  if (scoped) return belowFloor || hard > 0 ? 1 : 0;
  return belowFloor || v2Hard.length > 0 ? 1 : r.exitCode;
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (e) {
    if (!(e instanceof NoEngine)) throw e;
    process.stderr.write(`FAIL gates: ${e.message}\n`);
    process.exitCode = 1;
  }
}
