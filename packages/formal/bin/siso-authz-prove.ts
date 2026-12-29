#!/usr/bin/env node
// siso-authz-prove: fail-closed CLI for multi-tenant RBAC + ABAC + Postgres RLS formal verification.
//   siso-authz-prove.ts [--model PATH] [--sql-dir DIR] [--json] [--out FILE] [--strict]
// Exit codes: 0 = PROVED, 1 = REFUTED, 2 = ERROR.
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildErrorReceipt, proveFromInputs } from '../authz-prover.ts';
import type { AuthzProofReceipt, AuthzVerdict } from '../authz-prover.ts';

const USAGE = 'usage: siso-authz-prove.ts [--model PATH] [--sql-dir DIR] [--json] [--out FILE] [--strict]\n';

export interface ParsedAuthzArgs {
  readonly modelPath?: string;
  readonly sqlDir?: string;
  readonly outPath?: string;
  readonly json: boolean;
  readonly strict: boolean;
}

export function verdictToExitCode(verdict: AuthzVerdict): number {
  if (verdict === 'PROVED') return 0;
  if (verdict === 'REFUTED') return 1;
  return 2;
}

export function parseAuthzArgs(argv: readonly string[]): ParsedAuthzArgs | { readonly usageError: string } {
  let modelPath: string | undefined;
  let sqlDir: string | undefined;
  let outPath: string | undefined;
  let json = false;
  let strict = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--help' || a === '-h') {
      return { usageError: USAGE };
    } else if (a === '--model') {
      const next = argv[++i];
      if (next === undefined || next.startsWith('-')) return { usageError: `--model requires a JSON path\n${USAGE}` };
      modelPath = resolve(next);
    } else if (a === '--sql-dir') {
      const next = argv[++i];
      if (next === undefined || next.startsWith('-')) return { usageError: `--sql-dir requires a directory path\n${USAGE}` };
      sqlDir = resolve(next);
    } else if (a === '--out') {
      const next = argv[++i];
      if (next === undefined || next.startsWith('-')) return { usageError: `--out requires a file path\n${USAGE}` };
      outPath = resolve(next);
    } else if (a === '--json') {
      json = true;
    } else if (a === '--strict') {
      strict = true;
    } else {
      return { usageError: `unknown argument "${a}"\n${USAGE}` };
    }
  }

  if (modelPath === undefined && sqlDir === undefined) {
    return { usageError: `missing --model or --sql-dir\n${USAGE}` };
  }

  return {
    ...(modelPath !== undefined ? { modelPath } : {}),
    ...(sqlDir !== undefined ? { sqlDir } : {}),
    ...(outPath !== undefined ? { outPath } : {}),
    json,
    strict,
  };
}

export function renderAuthzReceiptText(receipt: AuthzProofReceipt): string {
  const lines: string[] = [];
  lines.push(`${receipt.verdict} siso-authz-prove (${receipt.digest})`);
  if (receipt.error !== undefined) {
    lines.push(`  error: ${receipt.error}`);
    return `${lines.join('\n')}\n`;
  }
  lines.push(
    `  stats: tables=${receipt.stats.tablesAnalyzed} policies=${receipt.stats.policiesAnalyzed} `
    + `functions=${receipt.stats.functionsAnalyzed} roles=${receipt.stats.rolesAnalyzed} `
    + `principals=${receipt.stats.principalsAnalyzed} states=${receipt.stats.statesExplored}`,
  );
  for (const inv of receipt.invariants) {
    lines.push(`  [${inv.status}] ${inv.id}: ${inv.summary}`);
  }
  if (receipt.counterexamples.length > 0) {
    lines.push('  counterexamples:');
    for (const cx of receipt.counterexamples) {
      const loc = [
        cx.table !== undefined ? `table=${cx.table}` : '',
        cx.policy !== undefined ? `policy=${cx.policy}` : '',
        cx.fn !== undefined ? `fn=${cx.fn}` : '',
        cx.rolePath !== undefined ? `path=${cx.rolePath.join('->')}` : '',
      ].filter((p) => p.length > 0).join(' ');
      lines.push(`    - [${cx.invariant}] ${cx.summary}${loc !== '' ? ` (${loc})` : ''}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function main(argv: readonly string[]): number {
  process.env['TZ'] = 'UTC';
  const parsed = parseAuthzArgs(argv);
  if ('usageError' in parsed) {
    if (argv.includes('--json')) {
      const errReceipt = buildErrorReceipt(parsed.usageError.trim());
      process.stdout.write(`${JSON.stringify(errReceipt, null, 2)}\n`);
    } else {
      process.stderr.write(parsed.usageError);
    }
    return 2;
  }

  const receipt = proveFromInputs(
    {
      ...(parsed.modelPath !== undefined ? { modelPath: parsed.modelPath } : {}),
      ...(parsed.sqlDir !== undefined ? { sqlDir: parsed.sqlDir } : {}),
    },
    { strict: parsed.strict },
  );

  if (parsed.outPath !== undefined) {
    mkdirSync(dirname(parsed.outPath), { recursive: true });
    writeFileSync(parsed.outPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  }

  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  } else {
    process.stdout.write(renderAuthzReceiptText(receipt));
  }
  return verdictToExitCode(receipt.verdict);
}

if (
  process.argv[1] !== undefined
  && existsSync(process.argv[1])
  && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  process.exitCode = main(process.argv.slice(2));
}
