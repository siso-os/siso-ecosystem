#!/usr/bin/env node
// node packages/gates/bin/siso-gates.ts [check] [--repo DIR] [--config FILE] [--baseline FILE.json|DIR]
//   [--write-baseline | --init-baseline] [--only gate,gate] [--workers N] [--json] [--today YYYY-MM-DD] [--fail-below T0..T3] [--no-v2]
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
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ConfigError, loadConfig, loadRepoConfig } from '../config.ts';
import type { EngineConfig } from '../config.ts';
import { compare, loadBaseline, writeBaseline } from '../baseline.ts';
import { check } from '../engine.ts';
import { isRecord } from '../../contract/contract.api.ts';
import { formatText, toJson } from '../report.ts';
import { isTier, tierBelow, trustTier } from '../tier.ts';
import { runV2 } from '../v2/engine.ts';
import { appendRuleEvents } from '../v2/rule-events.ts';
import { formatFinding as formatV2 } from '../v2/types.ts';

const USAGE = 'usage: siso-gates.ts [check] [--repo DIR] [--config FILE] [--baseline PATH] [--write-baseline|--init-baseline] '
  + '[--only a,b] [--workers N] [--json] [--fail-below T3] [--changed [--base REF]] [--tree SHA --out FILE] [--record-events] [--no-v2] [--] [FILE ...]\n';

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

export async function main(argv: readonly string[]): Promise<number> {
  const rest = argv[0] === 'check' ? argv.slice(1) : argv;
  const separator = rest.indexOf('--');
  const flags = separator < 0 ? rest : rest.slice(0, separator);
  const positional = separator < 0 ? [] : rest.slice(separator + 1);
  // An unknown flag is a usage error (exit 2), never a silently weaker run.
  const VALUED = new Set(['--repo', '--root', '--config', '--baseline', '--only', '--workers', '--today', '--fail-below', '--base', '--tree', '--out']);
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
  const workers = opt('--workers');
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
  const [r, result] = await Promise.all([
    check(root, config, {
      today, ...paths,
      ...(full && changed && !writeMode ? { reportPaths: changed } : {}),
      ...(workers !== undefined ? { workers: Number(workers) } : {}),
      ...(baseline !== undefined ? { baseline: resolve(baseline) } : {}),
      ...(writeMode ? { writeBaseline: writeMode } : {}),
      ...(selected ? { only: selected.filter(g => g !== 'v2') } : {}),
    }),
    withV2 ? runV2({ repo: root, today, v1: false, recordRuleEvents: false, ...paths }) : null,
  ]);
  const v2Raw = result?.findings ?? [];
  const v2 = full && scoped ? v2Raw.filter(f => scoped.has(f.file)) : v2Raw;
  // The CLI runs v1 separately. Record both engines once, after applying the reporting scope.
  if (flags.includes('--record-events') || process.env['SISO_RULE_EVENTS'] === '1') {
    const suppressed = result?.suppressed ?? [];
    appendRuleEvents(root, today, [...r.findings, ...v2], scoped ? suppressed.filter(f => scoped.has(f.file)) : suppressed);
  }
  const v2Errors = v2.filter((f) => f.severity === 'error');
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
  const v2Hard = writeMode && v2Base !== null ? [] : v2Cmp ? v2Errors.filter((f) => v2Regressed.has(f)) : v2Errors;
  const v2Baselined = v2Errors.length - v2Hard.length;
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
    const regressions = [...v1Reg, ...v2Hard].map(f => `${f.rule}:${f.file}:${f.line}`);
    const receipt = { schema: 'siso.audit/1', scope, tree: opt('--tree') ?? '', tier, hard, soft, baselinedHard, ratchet: { regressions }, findings };
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(resolve(out), `${JSON.stringify(receipt, null, 1)}\n`);
  }
  if (flags.includes('--json')) {
    const json = toJson(r, cwd);
    const report = { ...(isRecord(json) ? json : {}), scope,
      filesScanned: r.scan.files.length, v2, tier, hard, soft, baselinedHard };
    process.stdout.write(JSON.stringify(report, null, 1) + '\n');
  } else {
    if (scoped && !full) process.stdout.write('File-local checks (repository checks run on the full tree)\n');
    process.stdout.write(formatText(r, cwd) + '\n');
    if (withV2) {
      // Baselined v2 debt is counted, not printed: only what a run must fix (new errors) and the warnings are listed.
      for (const finding of v2Base === null ? v2 : [...v2Hard, ...v2Soft]) process.stdout.write(formatV2(finding) + '\n');
      const failed = v2Base === null ? v2.length > 0 : v2Hard.length > 0;
      const held = v2Baselined ? `, ${v2Baselined} baselined` : '';
      process.stdout.write(`${failed ? 'FAIL' : 'PASS'} v2: ${v2Hard.length} error(s)${held}, ${v2Soft.length} warning(s)\n`);
    }
    const held = baselinedHard ? `, ${baselinedHard} baselined hard` : '';
    const floorText = belowFloor ? `; below the floor ${floor}` : '';
    process.stdout.write(`Trust Tier ${tier}: ${hard} hard, ${soft} soft${held} (${reason})${floorText}\n`);
  }
  if (scoped) return belowFloor || hard > 0 ? 1 : 0;
  return belowFloor || v2Hard.length > 0 ? 1 : r.exitCode;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
