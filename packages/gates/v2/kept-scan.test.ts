// What the scan said of a file is said again only while the file, its path and the words of the repo are the same.
//   TZ=UTC node --test packages/gates/v2/kept-scan.test.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { NO_WORDS, type Said } from '../../scan/scan.api.ts';
import { keptScan } from './kept-scan.ts';
import { runV2 } from './engine.ts';

/** A mistake for each thing the scan looks for. */
const BAD: Readonly<Record<string, string>> = {
  'src/money.ts': 'export const amount = 0.1 + parseFloat("2");\n',
  'src/role.ts': "export const ok = (role: string): boolean => role === 'admin';\n",
  'src/quiet.ts': '// @ts-ignore\nexport const a: number = "b";\n',
  'src/late.test.ts': "import { test } from 'node:test';\ntest.skip('later', () => undefined);\n",
  'src/key.ts': `export const at = '${['AKIA', 'QYLPMN5HFIQR7XYA'].join('')}';\n`,
  'src/pure.core.ts': 'export const now = (): number => Date.now();\n',
  'docs/a.md': '[gone](./nowhere.md)\n\nThe box has 12 GB.\n',
};
const CONFIG = { roles: { identifierWords: ['role'], names: ['admin'] }, claims: { file: 'claims.json' } };
const CLAIMS = JSON.stringify({ claims: [{ id: 'gb', wrong: 'box has 12 ?gb', truth: 'It has 32.' }] });
type Files = Readonly<Record<string, string>>;
interface Lanes { readonly lane: (name: string, files: Files) => string; readonly found: (repo: string, cached: boolean) => Promise<string[]> }
function lanes(t: TestContext): Lanes {
  const root = mkdtempSync(join(tmpdir(), 'v2-kept-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  const put = (dir: string, files: Files): void => {
    for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); }
  };
  return {
    lane: (name, files) => {
      const dir = join(root, name);
      put(dir, { 'gates.config.json': JSON.stringify(CONFIG), 'claims.json': CLAIMS, 'package.json': '{"name":"lane","type":"module"}\n', ...files });
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['add', '-A'], { cwd: dir });
      return dir;
    },
    found: async (repo, cached) => {
      const r = await runV2({ repo, today: '2026-12-10', noCache: !cached, env: { ...process.env, SISO_GATES_CACHE_DIR: join(root, 'cache') } });
      return r.findings.map((f) => `${f.file}:${f.line} ${f.rule} ${f.message}`).toSorted();
    },
  };
}

test('a lane with mistakes after a lane without any filled the cache is as red as without it, and so is its second run', async (t) => {
  const { lane, found } = lanes(t);
  const first = lane('first', Object.fromEntries(Object.keys(BAD).map((f) => [f, '\n']))), second = lane('second', BAD);
  await found(first, true);
  const plain = await found(second, false);
  for (const f of Object.keys(BAD)) assert.ok(plain.some((x) => x.startsWith(`${f}:`)), `${f} has nothing: ${plain.join('\n')}`);
  assert.deepEqual(await found(second, true), plain);
  assert.deepEqual(await found(second, true), plain);
});

test('other words in the config, another claim or a file a link needs: the kept answers do not speak for them', async (t) => {
  const { lane, found } = lanes(t), dir = lane('one', BAD);
  await found(dir, true);
  const same = async (what: string): Promise<string[]> => {
    const now = await found(dir, true);
    assert.deepEqual(now, await found(dir, false), what);
    return now;
  };
  writeFileSync(join(dir, 'gates.config.json'), JSON.stringify({ ...CONFIG, roles: { identifierWords: ['role'], names: ['captain'] } }));
  await same('another role');
  writeFileSync(join(dir, 'claims.json'), CLAIMS.replace('12 ?gb', '13 ?gb'));
  assert.ok(!(await same('another claim')).some((x) => x.includes('retired')));
  writeFileSync(join(dir, 'docs/nowhere.md'), 'here\n');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  assert.ok(!(await same('the file is there now')).some((x) => x.startsWith('docs/a.md')));
});

test('kept: only an answer about a file that was read, and that still holds what it held when it was asked about', () => {
  const kept = new Map<string, unknown>(), text = new Map([['a', '1'], ['b', '1'], ['c', '1'], ['d', '1'], ['f', '1']]);
  const content = (f: string): string => { const s = text.get(f); if (s === undefined) throw new Error('gone'); return s; };
  const asks = ['a', 'b', 'c', 'd', 'e', 'f'].map((path) => ({ path, kind: 'source', has: '1' }));
  const ask = (): ReturnType<typeof keptScan> => keptScan({ asks, spec: NO_WORDS }, (k) => kept.get(k) ?? null, content);
  const run = ask();
  const said = new Map<string, Said>(['a', 'b', 'c', 'e', 'f'].map((path): [string, Said] => [path,
    { path, bytes: 7, ...(path === 'b' ? { error: true as const } : { sg: true as const }) }]));
  text.set('c', '2'); // somebody saved it while the engine read
  for (const [k, v] of run.learned(said)) kept.set(k, v);
  const next = ask();
  assert.deepEqual(next.scan.asks.map((a) => a.path), ['b', 'c', 'd', 'e']);
  const all = next.all(new Map([['b', { path: 'b' }]]));
  const own = (path: string): [string, Said] => [path, { path, bytes: 7 }];
  assert.deepEqual(all, new Map([['b', { path: 'b' }], own('a'), own('f')]), 'what v2 has to say of a file it keeps itself');
  text.set('a', '2');
  assert.equal(ask().scan.asks.length, 5);
});
