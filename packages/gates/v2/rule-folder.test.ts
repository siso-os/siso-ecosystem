// The engine says which files ast-grep can leave out. Every rule it may not know all of has to end in ast-grep reading every file.
//   TZ=UTC node --test packages/gates/v2/rule-folder.test.ts
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { astGrepRules } from './lint-owners.ts';
import { ruleFolder, strange } from './rule-folder.ts';

const good = 'id: made-up\nlanguage: typescript\nrule:\n  kind: string\n';
function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'rule-folder-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

test('it holds every rule, those of deeper folders and of the same name too, one to vouch for each language, and it can go', (t) => {
  const more = folder(t);
  mkdirSync(join(more, 'deeper'));
  writeFileSync(join(more, 'deeper/ban-empty-catch.yaml'), good.replace('made-up', 'own-rule')); // the name of another rule file, further down
  const got = ruleFolder([...astGrepRules.dirs, more]);
  assert.ok('dir' in got);
  const rules = readdirSync(got.dir).map((f) => readFileSync(join(got.dir, f), 'utf8')).join('\n');
  for (const r of ['ban-empty-catch', 'own-rule', 'one-pass-read-tsx', 'one-pass-read-typescript']) assert.ok(rules.includes(`id: ${r}\n`), r);
  got.done();
  assert.equal(existsSync(got.dir), false);
});

test('a rule with something the engine may not know is refused, and the word named', () => {
  assert.equal(strange(`# why\n${good}message: |\n  two\n  lines\n`), null);
  // beside the rule: refused here, for the engine would read past it
  const beside: [string, RegExp][] = [
    [`${good}rewriters:\n  - id: x\n`, /rewriters/], [`${good}---\n${good}`, /---/],
    [good.replace('typescript', 'html'), /language "html"/],
    [good.replace('language: typescript\n', ''), /language ""/], [`${good}files:\n  - glob: "**/*.ts"\n    caseInsensitive: true\n`, /file pattern/],
    ['{ id: x, language: typescript }\n', /id: x/], [good.replace('made-up', 'one-pass-read-tsx'), /id of its own/]];
  for (const [text, why] of beside) assert.match(strange(text) ?? 'nothing', why);
});
