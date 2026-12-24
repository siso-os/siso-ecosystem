// What a build of the engine must do, on small trees with planted mistakes. The workflow that makes the binaries runs this on each
// kind of machine, before anything is pinned: ONEPASS_BIN=<onepass> node --test packages/engine/judge.test.ts
// With no build to judge, it asks whether the judge itself objects to a program that finds nothing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { writeFileWhole } from '../contract/contract.api.ts';

const HERE = import.meta.dirname, RULES = join(HERE, '../lint/ast-grep/rules'), SECRETS = join(HERE, 'gitleaks.toml');
const GOOD = `id: no-sync-read
language: typescript
message: a sync read stops every other request; use readFile
at: apps/api/a.ts
files: ['apps/api/**']
rule:
  pattern: fs.readFileSync($$$A)
mistake: |
  const t = fs.readFileSync('a');
clean: |
  const t = await fs.readFile('a'); // not fs.readFileSync('a')
`;
interface Said { readonly code: number | null; readonly out: string }

function judge(bin: string, say: (line: string) => void): boolean {
  const top = mkdtempSync(join(tmpdir(), 'engine-judge-')), repo = join(top, 'r'), checks = join(top, 'c');
  let ok = true;
  const run = (cmd: string, args: readonly string[]): Said => {
    const r = spawnSync(cmd, [...args], { cwd: repo, encoding: 'utf8', timeout: 20_000 });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const put = (file: string, text: string): void => { writeFileWhole(join(repo, file), text); };
  const git = (...args: string[]): void => {
    const r = run('git', ['-c', 'user.name=judge', '-c', 'user.email=judge@example.invalid', '-c', 'commit.gpgsign=false', ...args]);
    if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.out}`);
  };
  const told = (name: string, good: boolean, r: Said): void => {
    say(good ? `ok    ${name}` : `WRONG ${name}: exit ${String(r.code)}\n${r.out.slice(0, 600)}`);
    ok &&= good;
  };
  const check = (text: string): void => { writeFileWhole(join(checks, 'no-sync-read.yml'), text); };
  const tried = (name: string, from: string | RegExp, to: string, code: number, words: string): void => {
    const text = GOOD.replace(from, () => to);
    check(text);
    const r = run(bin, ['try', checks]);
    told(name, (from === '' || text !== GOOD) && r.code === code && r.out.includes(words), r);
  };
  const pattern = '  pattern: fs.readFileSync($$$A)', mistake = "  const t = fs.readFileSync('a');\n", clean = /^ {2}const t = await.*$/m;
  try {
    mkdirSync(repo);
    git('init', '-q');
    // A check a repo writes for itself: a good one passes, and each way one can be wrong is told.
    tried('a good check', '', '', 0, '1 checks, 0 wrong');
    tried('it misses its mistake', mistake, '  const t = 1;\n', 1, 'does not catch its own mistake');
    tried('it objects to its twin', clean, '  fs.readFileSync(1);', 1, 'objects to its clean twin');
    tried('a mistake that does not parse', mistake, '  const = ;\n', 1, 'its mistake does not parse');
    tried('a word that is no key', 'message:', 'mesage:', 2, 'mesage is not a word of a check file');
    tried('no clean twin', /^clean:[^]*/m, '', 2, 'it has no clean');
    tried('the wrong id', 'id: no-sync-read', 'id: other', 2, 'the id is the name of the file');
    tried('a path it does not read', 'at: apps/api/a.ts', 'at: apps/web/a.ts', 2, 'it does not read apps/web/a.ts');
    tried('no such kind', pattern, '  kind: no_such', 2, 'no node kind no_such');
    tried('a slip inside the rule', pattern, `${pattern}\n  insde: { kind: try_statement }`, 2, 'insde is not a word this engine knows');
    tried('nthChild', pattern, `${pattern}\n  nthChild: 1`, 2, 'nthChild is not a word this engine knows');
    tried('a pattern as an object', pattern, '  pattern: { context: "a(1)", selector: call_expression }', 2, 'a pattern given as an object is not');
    put('apps/api/x.ts', "fs.readFileSync('x')\n");
    put('apps/web/x.ts', "fs.readFileSync('x')\n");
    git('add', '.');
    check(GOOD);
    const found = run(bin, ['check', `--checks=${checks}`]);
    told('a run finds it, and only where it reads', found.code === 1 && /^check apps\/api\/x\.ts:1 no-sync-read a sync read [^\n]*\n$/.test(found.out), found);
    check(GOOD.replace(mistake, '  const t = 1;\n'));
    const broken = run(bin, ['check', `--checks=${checks}`]);
    told('a broken check breaks the run', broken.code === 2 && broken.out.includes('does not catch its own mistake'), broken);

    // A tracked file that git ignores is still read, also when git keeps its index in two files or folds folders in it.
    const parses = (name: string, want: number): void => {
      const r = run(bin, ['check', `--rules=${RULES}`, `--secrets=${SECRETS}`]);
      told(name, (r.out.match(/^parse /gm) ?? []).length === want, r);
    };
    const bad = 'const = ;\n';
    put('.gitignore', '*.log.ts\n');
    put('a/coverage/old.log.ts', bad);
    put('c/coverage/old.log.ts', bad);
    git('add', '-f', '.');
    git('commit', '-qm', 'one');
    put('a/coverage/untracked.log.ts', bad);
    parses('a whole index', 2);
    git('update-index', '--split-index');
    put('a/coverage/new.log.ts', bad);
    git('add', '-f', 'a/coverage/new.log.ts');
    const split = readdirSync(join(repo, '.git')).some((f) => f.startsWith('sharedindex.'));
    parses('a split index', split ? 3 : -1);
    git('update-index', '--no-split-index');
    git('commit', '-qm', 'two');
    git('sparse-checkout', 'set', '--cone', '--sparse-index', 'a');
    put('c/coverage/old.log.ts', bad);
    parses('a sparse index', readFileSync(join(repo, '.git/index')).includes('sdir') ? 3 : -1);

    // The repo's own allowlists: one for the whole tree, one kept for a rule by targetRules, one that asks for path and text together.
    const key = ['AKIA', 'QWERTYUIOPASDFGH'].join(''), row = `const id = "${key}"\n`;
    for (const f of ['k/one.txt', 'k/two.txt']) put(f, row);
    const secrets = (name: string, toml: string, want: readonly string[], code = 1): void => {
      put('.gitleaks.toml', `[extend]\nuseDefault = true\n\n[[allowlists]]\n${toml}\n`);
      const r = run(bin, ['check', `--rules=${RULES}`, `--secrets=${SECRETS}`]);
      const got = [...r.out.matchAll(/^gitleaks (\S+):\d+ aws-access-token/gm)].map((m) => m[1]);
      told(name, r.code === code && got.join(' ') === want.join(' '), r);
    };
    secrets('an allowlist for the whole tree', "paths = ['''one''']", ['k/two.txt']);
    secrets('targetRules names the rule', "targetRules = ['aws-access-token']\npaths = ['''one''']", ['k/two.txt']);
    secrets('targetRules names another', "targetRules = ['github-pat']\npaths = ['''one''']", ['k/one.txt', 'k/two.txt']);
    const both = `condition = "AND"\ntargetRules = ['aws-access-token']\npaths = ['''one''']\nregexes = `;
    secrets('path and text together', `${both}['''QWERTY''']`, ['k/two.txt']);
    secrets('path without the text', `${both}['''ZZZ''']`, ['k/one.txt', 'k/two.txt']);
    secrets('a rule nobody has', "targetRules = ['no-such-rule']\npaths = ['''one''']", [], 2);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
  return ok;
}

const build = process.env['ONEPASS_BIN'];
if (build !== undefined) {
  test('every planted mistake is caught by this build, and nothing else is', () => {
    const lines: string[] = [];
    assert.ok(judge(resolve(build), (l) => { lines.push(l); }), lines.filter((l) => l.startsWith('WRONG')).join('\n'));
    process.stdout.write(`${lines.join('\n')}\n`);
  });
}

test('the judge objects to a program that finds nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'engine-judged-')), bin = join(dir, 'onepass'), lines: string[] = [];
  try {
    writeFileSync(bin, '#!/bin/sh\necho "1 checks, 0 wrong"\n', { mode: 0o755 });
    assert.equal(judge(bin, (l) => { lines.push(l); }), false);
    assert.equal(lines.filter((l) => l.startsWith('ok ')).length, 1, lines.join('\n'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
