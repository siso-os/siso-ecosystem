// A cold boot orients in at most three reads: CLAUDE.md (auto-loaded, with every file it @-includes) names every
// command, wall and package, and `npm run ctx <slice>` is the one more read that opens a slice. A new package that
// AGENTS.md does not name, or a command an agent has to go looking for, turns this red.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseJson } from '../packages/contract/contract.api.ts';
import { KIT_ROOT, runTs } from '../test-support/support.ts';

const BUDGET = 3;

/** CLAUDE.md and every file its `@path` lines include, transitively: what the harness loads before the first turn. */
function bootSet(root: string): string[] {
  const seen: string[] = [];
  const visit = (rel: string): void => {
    if (seen.includes(rel)) return;
    seen.push(rel);
    for (const line of readFileSync(join(root, rel), 'utf8').split('\n')) {
      const m = /^@(\S+)\s*$/.exec(line.trim());
      if (m?.[1]) visit(m[1]);
    }
  };
  visit('CLAUDE.md');
  return seen;
}

test(`a cold boot needs at most ${BUDGET} reads: the boot set plus one ctx call cover every command, wall and package`, () => {
  const boot = bootSet(KIT_ROOT);
  const text = boot.map((f) => readFileSync(join(KIT_ROOT, f), 'utf8')).join('\n');
  const reads = boot.length + 1; // + `npm run ctx <slice>`
  assert.ok(reads <= BUDGET, `cold boot takes ${reads} reads (${boot.join(', ')} + ctx); the budget is ${BUDGET}`);

  const pkg = parseJson(readFileSync(join(KIT_ROOT, 'package.json'), 'utf8'));
  assert.ok(isRecord(pkg) && isRecord(pkg['scripts']));
  for (const cmd of ['verify', 'check:fast', 'test', 'test:cold', 'ctx', 'gates', 'prove', 'scaffold:slice', 'oss-check', 'crucible']) {
    assert.ok(cmd in pkg['scripts'], `package.json has no ${cmd} script`);
    const said = cmd === 'test' ? /`npm test`/ : new RegExp(`npm run ${cmd.replace(/[:-]/g, '\\$&')}\\b`);
    assert.match(text, said, `the boot set never names ${cmd}: an agent would have to go looking for it`);
  }
  const packages = readdirSync(join(KIT_ROOT, 'packages')).filter((d) => statSync(join(KIT_ROOT, 'packages', d)).isDirectory());
  const unnamed = packages.filter((d) => !new RegExp(`\`(?:packages/)?${d}\``).test(text));
  assert.deepEqual(unnamed, [], 'every package is named in the boot set, so finding a module costs no extra read');
});

test('the third read is real: ctx opens a slice in one call, with its doors and its test command', () => {
  const r = runTs('bin/siso-ctx.ts', ['scan']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /packages\/scan\/index\.ts/);
  assert.match(r.stdout, /node --test/);
});
