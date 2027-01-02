#!/usr/bin/env node
// siso-promote-gate: admission checks before a client rule, gate or scar is promoted into the kit (Blueprint §3.2).
// It runs packages/scar-promote/vault/promote.ts: MIT header, no private terms / home paths / emails / secrets, no network or LLM
// imports, bad.* and good.* fixtures present, and the proof: an ast-grep rule candidate (exactly one *.yml rule) is run
// with the kit's own ast-grep on each fixture and must flag bad and pass good. A candidate with no runnable rule is refused.
//   siso-promote-gate.ts <dir> [--deny-file FILE] [--json]   exit 0 admitted, 1 refused, 2 usage / tool error
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkPromotionCandidate } from '../promote.ts';
import type { FixtureRun, PromoteOptions } from '../promote.ts';

const AST_GREP = fileURLToPath(new URL('../../../../node_modules/.bin/ast-grep', import.meta.url));

/** A runner that scans one fixture with the candidate's ast-grep rule: exit 0 = clean (ok), 1 = flagged. */
export function astGrepRunner(rulePath: string): (fixture: string) => FixtureRun {
  return (fixture) => {
    const r = spawnSync(AST_GREP, ['scan', '--rule', rulePath, '--error', fixture], { encoding: 'utf8' });
    if (r.error !== undefined) throw new Error(`ast-grep did not run: ${r.error.message}`);
    if (r.status !== 0 && r.status !== 1) throw new Error(`ast-grep exited ${String(r.status)}: ${r.stderr.trim()}`);
    return { ok: r.status === 0 };
  };
}

function ruleOf(dir: string, files: readonly string[]): string | undefined {
  const rules = files.filter((f) => /\.ya?ml$/.test(f) && !/(?:^|\/)(?:bad|good)\./.test(f));
  return rules.length === 1 && rules[0] !== undefined ? join(dir, rules[0]) : undefined;
}

export function main(argv: readonly string[]): number {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], allowPositionals: true, options: { json: { type: 'boolean' }, 'deny-file': { type: 'string' } } });
  } catch (error) {
    console.error(`siso-promote-gate: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const dir = positionals[0] === undefined ? undefined : resolve(positionals[0]);
  if (dir === undefined || !existsSync(dir) || !statSync(dir).isDirectory()) {
    console.error('usage: siso-promote-gate.ts <dir> [--deny-file FILE] [--json]');
    return 2;
  }
  const denyFile = values['deny-file'];
  const denylist = denyFile === undefined ? [] : readFileSync(denyFile, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const probe = checkPromotionCandidate(dir, { denylist });
  const rule = ruleOf(dir, probe.files);
  const options: PromoteOptions = rule === undefined ? { denylist } : { denylist, runner: astGrepRunner(rule) };
  let report;
  try {
    report = checkPromotionCandidate(dir, options);
  } catch (error) {
    console.error(`siso-promote-gate: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  if (values.json === true) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const f of report.findings) console.log(`${f.rule}  ${f.path}  ${f.message}`);
    console.log(`siso-promote-gate: ${report.ok ? 'ADMITTED' : 'REFUSED'}  ${report.files.length} file(s), ${report.findings.length} finding(s)`);
  }
  return report.ok ? 0 : 1;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
