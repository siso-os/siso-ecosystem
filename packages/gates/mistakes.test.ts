// The three mistakes, each as an agent wrote it, beside the ways of writing it that are fine.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { knownMistakes } from './mistakes.ts';

const rules = (text: string, file = 'src/a.js'): string[] => knownMistakes(file, text).map((m) => m.rule);
const each = (want: string[], ...texts: readonly string[]): void => { for (const t of texts) assert.deepEqual(rules(t), want, t); };

describe('mistakes we have already paid for', () => {
  it('finds a request with no time limit', () => {
    each(['no-time-limit'], 'await fetch(url)', 'globalThis.fetch(url)', "fetch(url, { method: 'POST' })", 'fetch(`a/${f(x, { signal })}`)',
      "fetch(url, { headers: { ...headers, signal: 'x' }, body })", 'const signal = 1; fetch(url, {})', 'function go() { return fetch(url) }',
        'cond ? fetch(a) : { b }');
  });

  it('leaves alone a request that has a limit, or may have one', () => {
    each([], 'fetch(url, { signal })', 'fetch(url, { signal: AbortSignal.timeout(5) })', 'fetch(url, { method, ...options })', 'fetch(url, options)',
      'fetch(url, { [name]: 1 })', 'fetch(url, {}, 3)');
  });

  it('knows a request from a word, a method and a handler', () => {
    each([], "const s = 'fetch(url)'", '// fetch(url)', 'cache.fetch(url)', 'prefetch(url)', '$fetch(url)', 'fetch()', 'function fetch(url) { return 1 }',
      'export default { async fetch(request) { return 1 } }', 'export default { fetch(request): Promise<Response> { return 1 } }');
  });

  it('finds one request for every item at once', () => {
    each(['no-bound'], 'Promise.all(ids.map((id) => request(id)))', 'await Promise.allSettled(ids.map(async (id) => http.get(id)))',
      'Promise.all<Row>(ids.map<Row>((id) => request(id)))', 'Promise.all([...ids].map((id) => request(id)))', 'Promise.all(ids?.map((id) => request(id)))',
      'Promise.all(ids.slice(0, n).map((id) => request(id)))', 'Promise.all(ids.filter((x) => x.ok).map((id) => axios(id)))');
    assert.deepEqual(rules('Promise.all(ids.map((id) => fetch(id)))'), ['no-time-limit', 'no-bound']);
  });

  it('leaves alone a list with a known length, and work that sends nothing', () => {
    each([], 'Promise.all([a, b].map((id) => request(id)))', 'Promise.all(ids.slice(0, 20).map((id) => request(id)))',
      'Promise.all([request(a), request(b)])',
      'Promise.all(files.map((f) => readFile(f)))', 'Promise.all(waiting)', 'Promise.all()', "'Promise.all(ids.map((id) => request(id)))'");
  });

  it('finds a migration that stops everybody', () => {
    const sql = (text: string): string[] => rules(text, 'db/migrations/003_email.sql');
    for (const t of ['ALTER TABLE customers ALTER COLUMN email SET NOT NULL;', 'ALTER TABLE customers ADD CONSTRAINT c CHECK (email IS NOT NULL);',
      'ALTER TABLE customers ALTER COLUMN id TYPE bigint;']) assert.deepEqual(sql(t), ['locks-the-table'], t);
    for (const t of ['ALTER TABLE customers ADD CONSTRAINT c CHECK (email IS NOT NULL) NOT VALID;', 'CREATE INDEX i ON customers (email);',
      'ALTER TABLE customers VALIDATE CONSTRAINT c;\nALTER TABLE customers ALTER COLUMN email SET NOT NULL;',
      'CREATE TABLE t (id int);\nALTER TABLE t ALTER COLUMN id SET NOT NULL;']) assert.deepEqual(sql(t), [], t);
    assert.deepEqual(sql('ALTER TABLE a ALTER COLUMN b SET NOT NULL;\nALTER TABLE a VALIDATE CONSTRAINT c;'), ['locks-the-table'], 'proved too late');
    assert.deepEqual(rules('ALTER TABLE customers ALTER COLUMN email SET NOT NULL;', 'notes/email.sql'), [], 'not a migration');
    const fixes = ['ALTER TABLE a ALTER COLUMN b TYPE int;',
      'ALTER TABLE a ALTER COLUMN b SET NOT NULL;'].map((t) => knownMistakes('migrations/1.sql', t)[0]?.fix ?? '');
    assert.match(fixes[0] ?? '', /^Add a new column/);
    assert.match(fixes[1] ?? '', /NOT VALID/);
  });

  it('finds the safe way to add a rule done in one file, where it is not safe', () => {
    const add = 'ALTER TABLE a ADD CONSTRAINT c CHECK (b IS NOT NULL) NOT VALID;\n', prove = 'ALTER TABLE a VALIDATE CONSTRAINT c;\n';
    const lines = (text: string): number[] => knownMistakes('migrations/3.sql', text).map((m) => m.line);
    assert.deepEqual(lines(add + prove), [2]);
    assert.deepEqual(lines(`BEGIN;\n${add}${prove}COMMIT;\n`), [3]);
    assert.deepEqual(lines(`${add}${prove}ALTER TABLE z ALTER COLUMN y TYPE int;\n`), [2, 3], 'in the order they appear');
    for (const t of [prove, `${add}COMMIT;\n${prove}`, `${add}ALTER TABLE a VALIDATE CONSTRAINT other;`, `${prove}${add}`]) assert.deepEqual(lines(t), [], t);
    const { fix, message, ...where } = knownMistakes('migrations/3.sql', add + prove)[0] ?? { fix: '', message: '' };
    assert.deepEqual(where, { rule: 'locks-the-table', file: 'migrations/3.sql', line: 2, end: 2 });
    assert.match(message, /keeps the table locked/);
    assert.match(fix, /file of its own/);
  });

  it('says where a call begins and ends, in order, and how to put it right', () => {
    const found = knownMistakes('src/a.ts', '\nPromise.all(ids.map((id) =>\n  request(id),\n));\n\nfetch(\n  url,\n);\n');
    assert.deepEqual(found.map((m) => [m.rule, m.file, m.line, m.end]), [['no-bound', 'src/a.ts', 2, 4], ['no-time-limit', 'src/a.ts', 6, 8]]);
    assert.ok(found.every((m) => m.message.length > 20 && m.fix.length > 20));
    assert.deepEqual(rules('fetch(url'), [], 'half a file is not a finding');
  });

  it('reads only what people write', () => {
    for (const f of ['test/a.js', 'src/a.test.ts', 'src/a.spec.jsx', 'vendor/a.js', 'dist/a.js', 'a.min.js', 'a.py',
      'README.md']) assert.deepEqual(rules('fetch(url)', f), [], f);
    for (const f of ['a.js', 'a.mjs', 'a.cts', 'a.tsx', 'src/contest/a.jsx', 'src/latest.ts']) assert.deepEqual(rules('fetch(url)', f), ['no-time-limit'], f);
    assert.deepEqual([rules(`fetch(url);${' '.repeat(1989)}`), rules(`fetch(url);${' '.repeat(1988)}`)], [[], ['no-time-limit']]);
  });

  it('runs on any git project, new files too', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistakes-')), cli = resolve(import.meta.dirname, '../../bin/siso-mistakes.ts');
    t.after(() => { rmSync(dir, { recursive: true, force: true }); });
    const run = () => { const r = spawnSync(process.execPath, [cli, dir], { encoding: 'utf8' }); return [r.status, r.stdout, r.stderr] as const; };
    assert.deepEqual([run()[0], /not a git project/.test(run()[2])], [2, true]);
    spawnSync('git', ['init', '-q'], { cwd: dir });
    assert.deepEqual(run().slice(0, 2), [0, 'siso-mistakes: none found\n']);
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src/a.js'), 'fetch(url)\n');
    const [status, said] = run();
    assert.equal(status, 1);
    assert.match(said, /^src\/a\.js:1 no-time-limit: .*\n {2}fix: .*\nsiso-mistakes: 1 found\n$/);
  });
});
