#!/usr/bin/env node
// siso-unwired-audit: which packages of a repo does nothing use? See ../unwired-ferraris.ts for what counts.
//   siso-unwired-audit.ts [<repo>] [--json | --markdown] [--strict]
//   siso-unwired-audit.ts [<repo>] --plan [--json]   where CI should run what it does not run yet, module by module (src/ci-wiring-plan.ts)
// Exit 0 = read, 1 = with --strict: an orphan without a dated allowance, or an allowance that does not hold, 2 = usage or nothing to read.
import { parseArgs } from 'node:util';
import { buildCiWiringPlan, renderCiWiringPlan, scanModuleWiringDepth } from '../src/ci-wiring-plan.ts';
import { auditUnwired, toMarkdown } from '../unwired-ferraris.ts';

const USAGE = 'usage: siso-unwired-audit.ts [<repo>] [--json | --markdown] [--strict] | [<repo>] --plan [--json]\n';

function run(argv: readonly string[]): 0 | 1 | 2 {
  try {
    const { values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, options: {
      json: { type: 'boolean', default: false }, markdown: { type: 'boolean', default: false }, strict: { type: 'boolean', default: false },
      plan: { type: 'boolean', default: false },
    } });
    if (positionals.length > 1 || (values.json && values.markdown)) throw new Error('one repo and one format');
    if (values.plan) {
      if (values.strict) throw new Error('--plan advises, --strict refuses: ask for one');
      process.stdout.write(renderCiWiringPlan(buildCiWiringPlan(scanModuleWiringDepth(positionals[0] ?? '.')), values.json ? 'json' : 'markdown'));
      return 0;
    }
    const report = auditUnwired(positionals[0] ?? '.', new Date().toISOString().slice(0, 10));
    const { counts, packages, problems } = report;
    if (values.json) process.stdout.write(`${JSON.stringify(report, null, 1)}\n`);
    else if (values.markdown) process.stdout.write(toMarkdown(report));
    else {
      for (const p of packages) {
        if (p.status === 'unused' || p.status === 'synthetic-only') process.stdout.write(`${p.status} ${p.name}\n`);
      }
      process.stdout.write(
        `${packages.length} packages: ${counts['runtime-plug']} runtime-plug, ${counts['consumer-used']} consumer-used, `
          + `${counts['synthetic-only']} synthetic-only, ${counts.unused} unused\n`,
      );
    }
    if (!values.strict) return 0;
    for (const problem of problems) process.stderr.write(`${problem}\n`);
    return report.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`siso-unwired-audit: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
}

process.exitCode = run(process.argv.slice(2));
