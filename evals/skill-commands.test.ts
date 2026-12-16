// skill-commands: the static resolver verify-skills runs over every SKILL.md command (SYS-6). Pure cases on a fake tree.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandLines, expand, skillCommandFindings, words, type CommandContext } from './skill-commands.ts';

const TREE = new Set(['packages/radar/bin/siso-radar-bench.ts', 'evals/verify-skills.ts', 'skills/demo/check.mjs', 'bin/siso.ts']);
const ctx: CommandContext = { exists: (rel) => TREE.has(rel), skillDir: 'skills/demo', scripts: new Set(['verify', 'ctx']), minRuns: 5 };
const fence = (body: string): string => `# demo\n\n\`\`\`sh\n${body}\n\`\`\`\n`;
const findings = (body: string, c: CommandContext = ctx): string[] => skillCommandFindings(fence(body), c);

test('control: real scripts, a skill-local script, $FLEET paths, known npm scripts and placeholders pass', () => {
  assert.deepEqual(findings([
    'BENCH="$FLEET/packages/radar/bin/siso-radar-bench.ts"  # the one canonical bench',
    'node "$BENCH" --check',
    'node "$BENCH" --candidate x --baseline-cmd "node_modules/.bin/tsc" \\',
    '  --candidate-cmd "node fake.ts" --runs 5 > bench.json',
    'node "${FLEET:-$PWD}/evals/verify-skills.ts" "$FLEET"',
    'node check.mjs ; echo "exit=$?"',
    'TZ=UTC npm run verify -- --no-cache && npm test',
    'node -e \'require("./missing.json")\' "$FLEET/nowhere.json"',
    'for i in 1 2 3; do node --test <file>.test.ts || exit 1; done',
    'node --test "$PACK"/*.test.ts',
    '# node gone.ts is a comment',
  ].join('\n')), []);
});

test('planted: a missing script fails with its line; a bad radar --runs and an unknown npm script fail', () => {
  assert.deepEqual(findings('node verify.mjs "$CATALOG"'), [
    'line 4: `node verify.mjs` names verify.mjs, which exists neither from the repo root nor from skills/demo',
  ]);
  assert.deepEqual(findings('node packages/radar/bin/siso-radar-bench.ts --runs=3'), [
    'line 4: the radar bench refuses `--runs 3`: it needs an integer >= 5 (floors.json minRuns)',
  ]);
  assert.deepEqual(findings('B="$FLEET/packages/radar/bin/siso-radar-bench.ts"\nnode "$B" --runs 2.5'), [
    'line 5: the radar bench refuses `--runs 2.5`: it needs an integer >= 5 (floors.json minRuns)',
  ]);
  assert.deepEqual(findings('npm run ctx lint && npm run nope'), ['line 4: `npm run nope` names a script package.json does not define']);
  assert.deepEqual(findings('npm run nope', { ...ctx, scripts: null }), [], 'a consumer with no package.json is not checked');
});

test('inline `node ...` spans in prose are read; other fences and prose words are not', () => {
  const src = 'Run `node gone.ts --x` first.\n\n```js\nnode alsogone.ts\n```\nnode prose.ts is a sentence.\n';
  assert.deepEqual(skillCommandFindings(src, ctx), ['line 1: `node gone.ts` names gone.ts, which exists neither from the repo root nor from skills/demo']);
});

test('helpers: continuation lines join, quotes and comments are handled, $FLEET expands to the root', () => {
  assert.deepEqual(commandLines(fence('a \\\n  b\nc')), [{ line: 4, text: 'a  b' }, { line: 6, text: 'c' }]);
  assert.deepEqual(words('x "a b" c; # d').map((t) => t.v), ['x', 'a b', 'c', ';']);
  assert.equal(expand('$FLEET/bin/x.ts ${FLEET:-$PWD}/y $UNSET', new Map()), 'bin/x.ts y $UNSET');
});
