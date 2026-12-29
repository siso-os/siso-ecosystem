#!/usr/bin/env node
// siso-formal: fail-closed CLI for tla-ts model checking, pure-reducer scanning, Quint Veil readiness and self-test.
//   siso-formal.ts <scan|check|status|self-test> [--repo DIR] [--file PATH]... [--tla-path PATH]
//     [--polarity proof|disproof] [--no-deadlock] [--max-stored-values N] [--workers N] [--allow-modified-license] [--json]
// Exit codes: 0 = PROVEN (or expected disproof), 1 = COUNTEREXAMPLE (or missed disproof), 2 = UNVERIFIED / SOUNDNESS / USAGE.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_MAX_STORED_VALUES,
  checkFormalStatus,
  checkTlaFiles,
  runFormalSelfTest,
  scanFormalTargets,
} from '../tla-runner.ts';
import type { FormalCheckReport, FormalPolarity } from '../tla-runner.ts';
import { main as authzProveMain } from './siso-authz-prove.ts';

const USAGE = 'usage: siso-formal.ts <scan|check|status|self-test|authz> [--repo DIR] [--file PATH] '
  + '[--tla-path PATH] [--polarity proof|disproof] [--no-deadlock] [--max-stored-values N] '
  + '[--workers N] [--allow-modified-license] [--json]\n';

interface ParsedArgs {
  readonly verb: string;
  readonly repoDir: string;
  readonly files: readonly string[];
  readonly tlaPath: string | undefined;
  readonly polarity: FormalPolarity;
  readonly checkDeadlock: boolean | undefined;
  readonly maxStoredValues: number;
  readonly workers: number;
  readonly allowModifiedLicense: boolean;
  readonly json: boolean;
}

function parseIntFlag(flag: string, raw: string | undefined): number {
  const n = Number(raw);
  if (raw === undefined || !Number.isInteger(n) || n <= 0) {
    throw new Error(`${flag} requires a positive integer`);
  }
  return n;
}

export function parseArgs(argv: readonly string[]): ParsedArgs | { readonly usageError: string } {
  const verb = argv[0] ?? '';
  if (!['scan', 'check', 'status', 'self-test'].includes(verb)) {
    return { usageError: verb === '' || verb === '--help' || verb === '-h' ? USAGE : `unknown verb "${verb}"\n${USAGE}` };
  }
  let repoDir = process.cwd();
  const files: string[] = [];
  let tlaPath: string | undefined;
  let polarity: FormalPolarity = 'proof';
  let checkDeadlock: boolean | undefined;
  let maxStoredValues = DEFAULT_MAX_STORED_VALUES;
  let workers = 1;
  let allowModifiedLicense = false;
  let json = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--repo' || a === '--root') {
      const next = argv[++i];
      if (next === undefined) return { usageError: `${a} requires a directory\n` };
      repoDir = resolve(next);
    } else if (a === '--file') {
      const next = argv[++i];
      if (next === undefined) return { usageError: '--file requires a path\n' };
      files.push(next);
    } else if (a === '--tla-path') {
      const next = argv[++i];
      if (next === undefined) return { usageError: '--tla-path requires a path\n' };
      tlaPath = next;
    } else if (a === '--polarity') {
      const next = argv[++i];
      if (next !== 'proof' && next !== 'disproof') return { usageError: '--polarity must be proof or disproof\n' };
      polarity = next;
    } else if (a === '--no-deadlock') {
      checkDeadlock = false;
    } else if (a === '--deadlock') {
      checkDeadlock = true;
    } else if (a === '--max-stored-values') {
      try { maxStoredValues = parseIntFlag(a, argv[++i]); } catch (e) { return { usageError: `${e instanceof Error ? e.message : String(e)}\n` }; }
    } else if (a === '--workers') {
      try { workers = parseIntFlag(a, argv[++i]); } catch (e) { return { usageError: `${e instanceof Error ? e.message : String(e)}\n` }; }
    } else if (a === '--allow-modified-license') {
      allowModifiedLicense = true;
    } else if (a === '--json') {
      json = true;
    } else if (a.startsWith('-')) {
      return { usageError: `unknown flag "${a}"\n${USAGE}` };
    } else {
      files.push(a);
    }
  }
  return { verb, repoDir, files, tlaPath, polarity, checkDeadlock, maxStoredValues, workers, allowModifiedLicense, json };
}

export function renderCheckText(r: FormalCheckReport): string {
  const lines: string[] = [];
  if (r.error !== undefined) {
    lines.push(`UNVERIFIED (${r.exitCode}): ${r.error}`);
    return `${lines.join('\n')}\n`;
  }
  const tag = r.exitCode === 0 ? 'PASS' : r.exitCode === 1 ? 'FAIL' : 'UNVERIFIED';
  lines.push(`${tag} siso-formal (${r.polarity}, tla@${r.tlaVersion ?? '?'}, license=${r.licenseStatus ?? '?'})`);
  for (const f of r.files) {
    const counts = f.exportCounts === null ? 'exports=?' : `exports=${f.exportCounts.called}/${f.exportCounts.functions}`;
    lines.push(
      `  [${f.status}] ${f.file} sha256=${f.sourceSha256.slice(0, 12)} `
      + `states=${f.generatedStates}/${f.distinctStates} depth=${f.depth} `
      + `deadlock=${String(f.checkDeadlock)} ${counts} (${f.compileMs}ms/${f.checkMs}ms)`,
    );
    if (f.violationName !== undefined) lines.push(`    violation: ${f.violationName} (trace steps: ${f.trace?.length ?? 0})`);
    for (const reason of f.soundnessReasons) lines.push(`    soundness: ${reason}`);
    if (f.error !== undefined && f.soundnessReasons.length === 0) lines.push(`    error: ${f.error}`);
  }
  return `${lines.join('\n')}\n`;
}

export async function main(argv: readonly string[]): Promise<number> {
  process.env['TZ'] = 'UTC';
  if (argv[0] === 'authz') {
    return authzProveMain(argv.slice(1));
  }
  const parsed = parseArgs(argv);
  if ('usageError' in parsed) {
    process.stderr.write(parsed.usageError);
    return 2;
  }
  if (parsed.verb === 'self-test') {
    const report = await runFormalSelfTest();
    if (parsed.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else {
      process.stdout.write(`${report.ok ? 'PASS' : 'FAIL'} siso-formal self-test (${report.checks.length} checks)\n`);
      for (const c of report.checks) process.stdout.write(`  [${c.ok ? 'ok' : 'fail'}] ${c.id}: ${c.detail}\n`);
    }
    return report.ok ? 0 : 2;
  }
  if (parsed.verb === 'scan') {
    const scan = scanFormalTargets(parsed.repoDir);
    if (parsed.json) process.stdout.write(`${JSON.stringify(scan, null, 2)}\n`);
    else {
      process.stdout.write(
        `siso-formal scan ${scan.repoDir}: ${scan.tlaModels.length} .tla.ts, `
        + `${scan.quintSpecs.length} .qnt, ${scan.candidates.length} TS candidates\n`,
      );
      for (const m of scan.tlaModels) process.stdout.write(`  [tla] ${m}\n`);
      for (const q of scan.quintSpecs) process.stdout.write(`  [quint] ${q}\n`);
      for (const c of scan.candidates) {
        const mode = c.directImportReady ? 'direct-import' : `extract(${[...c.nodeImports, ...(c.hasAsync ? ['async'] : [])].join(',')})`;
        process.stdout.write(`  [candidate:${mode}] ${c.path}\n`);
      }
    }
    return 0;
  }
  if (parsed.verb === 'status') {
    const st = checkFormalStatus(parsed.repoDir, parsed.tlaPath === undefined ? {} : { tlaPath: parsed.tlaPath });
    if (parsed.json) process.stdout.write(`${JSON.stringify(st, null, 2)}\n`);
    else {
      const tlaLine = st.tla.ok
        ? `tla@${st.tla.license.version ?? '?'} (${st.tla.license.status}) at ${st.tla.entryPath}`
        : `missing (${st.tla.error})`;
      process.stdout.write(`siso-formal status ${st.repoDir}\n  tla: ${tlaLine}\n`);
      process.stdout.write(`  quint: ${st.quint.binary ?? 'missing'} veilReady=${String(st.quint.veilReady)} (${st.quint.veilDetail})\n`);
      process.stdout.write(
        `  inventory: ${st.inventory.tlaModels.length} .tla.ts, `
        + `${st.inventory.quintSpecs.length} .qnt, ${st.inventory.candidates.length} candidates\n`,
      );
    }
    return 0;
  }
  const report = await checkTlaFiles({
    repoDir: parsed.repoDir,
    ...(parsed.files.length > 0 ? { files: parsed.files } : {}),
    ...(parsed.tlaPath === undefined ? {} : { tlaPath: parsed.tlaPath }),
    polarity: parsed.polarity,
    ...(parsed.checkDeadlock === undefined ? {} : { checkDeadlock: parsed.checkDeadlock }),
    maxStoredValues: parsed.maxStoredValues,
    workers: parsed.workers,
    allowModifiedLicense: parsed.allowModifiedLicense,
  });
  if (parsed.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else process.stdout.write(renderCheckText(report));
  return report.exitCode;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
