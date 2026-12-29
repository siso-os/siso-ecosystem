// Catches: shared-process test leaks (process.env, process.chdir, globalThis) passing undetected or leaking secret values in errors.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { isolationFlag } from './exec.ts';
import { checkBoundary, diffSnapshots, snapshotState } from './pure-sentinel.ts';

const SENTINEL_URL = pathToFileURL(join(import.meta.dirname, 'pure-sentinel.ts')).href;
const ISO_NONE = `${isolationFlag()}=none`;

interface RunResult {
  readonly status: number | null;
  readonly output: string;
}

function runTestFiles(
  cwd: string,
  files: readonly string[],
  opts: { readonly preload?: boolean; readonly env?: Readonly<Record<string, string>> } = {},
): RunResult {
  const args = [
    ...(opts.preload === false ? [] : ['--import', SENTINEL_URL]),
    '--test',
    ISO_NONE,
    '--test-reporter=tap',
    ...files,
  ];
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env, TZ: 'UTC' };
  delete env['NODE_TEST_CONTEXT'];
  const r = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    env,
    timeout: 15_000,
  });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

test('snapshotState hashes env values instead of retaining raw values and diffSnapshots reports names only', () => {
  const probeVal = ['sentinel', 'probe', 'value', '987654'].join('-');
  const before = snapshotState();
  const prev = process.env['SENTINEL_UNIT_KEY'];
  process.env['SENTINEL_UNIT_KEY'] = probeVal;
  try {
    const after = snapshotState();
    const stored = after.envHashes.get('SENTINEL_UNIT_KEY') ?? '';
    assert.match(stored, /^[0-9a-f]{64}$/);
    assert.notEqual(stored, probeVal);
    assert.deepEqual(diffSnapshots(before, after), ['env SENTINEL_UNIT_KEY']);
  } finally {
    if (prev === undefined) delete process.env['SENTINEL_UNIT_KEY'];
    else process.env['SENTINEL_UNIT_KEY'] = prev;
  }
  assert.doesNotThrow(() => { checkBoundary('unit-clean'); });
});

test('planted process.env.LEAKED_TEST_KEY leak passes without sentinel and is caught by sentinel without printing values', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pure-sentinel-env-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });

  const probeAdded = ['sentinel', 'added', 'do', 'not', 'print'].join('-');
  const probeMutated = ['sentinel', 'mutated', 'do', 'not', 'print'].join('-');
  const leaker = join(dir, '01-leak-env.test.ts');
  const next = join(dir, '02-clean.test.ts');
  const third = join(dir, '03-after-restore.test.ts');

  writeFileSync(
    leaker,
    [
      "import { test } from 'node:test';",
      "test('leaks env', () => {",
      `  process.env['LEAKED_TEST_KEY'] = ${JSON.stringify(probeAdded)};`,
      `  process.env['EXISTING_SENTINEL_VAR'] = ${JSON.stringify(probeMutated)};`,
      '});',
      '',
    ].join('\n'),
  );
  writeFileSync(
    next,
    "import { test } from 'node:test';\ntest('clean second file', () => {});\n",
  );
  writeFileSync(
    third,
    [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "test('sees restored env after sentinel reset', () => {",
      "  assert.equal(process.env['LEAKED_TEST_KEY'], undefined);",
      "  assert.equal(process.env['EXISTING_SENTINEL_VAR'], 'orig-value');",
      '});',
      '',
    ].join('\n'),
  );

  const extraEnv = { EXISTING_SENTINEL_VAR: 'orig-value' };
  const unguarded = runTestFiles(dir, [leaker, next], { preload: false, env: extraEnv });
  assert.equal(unguarded.status, 0, 'planted leak escapes without sentinel');

  const guarded = runTestFiles(dir, [leaker, next, third], { preload: true, env: extraEnv });
  assert.notEqual(guarded.status, 0, 'sentinel must fail closed on leaked env keys');
  assert.match(guarded.output, /env LEAKED_TEST_KEY/);
  assert.match(guarded.output, /env EXISTING_SENTINEL_VAR/);
  assert.doesNotMatch(guarded.output, new RegExp(probeAdded), 'must never print leaked env value');
  assert.doesNotMatch(guarded.output, new RegExp(probeMutated), 'must never print mutated env value');
  assert.match(guarded.output, /ok \d+ - sees restored env after sentinel reset/);
});

test('planted process.chdir() and globalThis.__leaked mutations are caught at file boundary and run end', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pure-sentinel-cwd-global-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const subdir = join(dir, 'nested');
  mkdirSync(subdir);

  const chdirLeaker = join(dir, '01-chdir.test.ts');
  const globalLeaker = join(dir, '02-global.test.ts');
  const clean = join(dir, '03-clean.test.ts');

  writeFileSync(
    chdirLeaker,
    `import { test } from 'node:test';\ntest('leaks cwd', () => { process.chdir(${JSON.stringify(subdir)}); });\n`,
  );
  writeFileSync(
    globalLeaker,
    "import { test } from 'node:test';\ntest('leaks global', () => { Reflect.set(globalThis, '__leaked', 'bad'); });\n",
  );
  writeFileSync(
    clean,
    "import { test } from 'node:test';\ntest('clean', () => {});\n",
  );

  // Caught at file boundary (01 -> 03).
  const cwdRun = runTestFiles(dir, [chdirLeaker, clean]);
  assert.notEqual(cwdRun.status, 0, 'sentinel must catch process.chdir leak');
  assert.match(cwdRun.output, /leaked cwd/);

  // Caught at run end in after() when the leaking file is the sole/last file.
  const globalRun = runTestFiles(dir, [globalLeaker]);
  assert.notEqual(globalRun.status, 0, 'sentinel must catch globalThis.__leaked in last file via after()');
  assert.match(globalRun.output, /global __leaked/);
});

test('module-scope mutation is caught on load and clean self-restoring files pass with exit 0', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pure-sentinel-mod-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });

  const modProbe = ['module', 'scope', 'sentinel', 'value'].join('-');
  const modLeaker = join(dir, '01-mod-leak.test.ts');
  const selfClean = join(dir, '02-self-clean.test.ts');

  writeFileSync(
    modLeaker,
    [
      "import { test } from 'node:test';",
      `process.env['MODULE_LEAK_KEY'] = ${JSON.stringify(modProbe)};`,
      "test('noop', () => {});",
      '',
    ].join('\n'),
  );
  writeFileSync(
    selfClean,
    [
      "import { test } from 'node:test';",
      "test('restores its own temp env var', (t) => {",
      "  process.env['TEMP_CLEAN_KEY'] = '1';",
      "  t.after(() => { delete process.env['TEMP_CLEAN_KEY']; });",
      '});',
      '',
    ].join('\n'),
  );

  const modRun = runTestFiles(dir, [modLeaker]);
  assert.notEqual(modRun.status, 0, 'sentinel must catch module-scope env mutation');
  assert.match(modRun.output, /module load leaked env MODULE_LEAK_KEY/);
  assert.doesNotMatch(modRun.output, new RegExp(modProbe));

  const cleanRun = runTestFiles(dir, [selfClean]);
  assert.equal(cleanRun.status, 0, `clean self-restoring test must pass:\n${cleanRun.output}`);
});

test('planted in-place changes of builtins, symbol keys and prototypes are named, and the next file gets the real ones back', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pure-sentinel-builtin-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const clean = join(dir, '02-clean.test.ts');
  writeFileSync(clean, [
    "import assert from 'node:assert/strict';", "import { test } from 'node:test';", "test('sees the real builtins', () => {",
    "  assert.ok(Date.now() > 1e12); assert.ok(Math.random() < 1); assert.match(String(fetch), /fetch/); assert.equal(typeof structuredClone, 'function');",
    "  assert.equal(Reflect.get(globalThis, Symbol.for('leak')), undefined); assert.equal(Reflect.get([], 'leak'), undefined);",
    "  assert.equal(new Date(0).getTime(), 0); assert.match(String(setTimeout), /TIMEOUT_MAX|function setTimeout/);", '});', '',
  ].join('\n'));
  const PLANTED: Readonly<Record<string, readonly [code: string, name: RegExp]>> = {
    'Date.now': ['Date.now = () => 0;', /leaked builtin Date\.now into/],
    'Math.random': ['Math.random = () => 7;', /leaked builtin Math\.random into/],
    fetch: ['globalThis.fetch = async () => new Response();', /leaked global fetch into/],
    'a timer function': ['Reflect.set(globalThis, "setTimeout", () => 0);', /leaked global setTimeout into/],
    'a symbol': ["Reflect.set(globalThis, Symbol.for('leak'), 1);", /leaked global Symbol\(leak\) into/],
    'a symbol that only looks like one of Node': ["Reflect.set(globalThis, Symbol.for('undici.mine'), 1);", /leaked global Symbol\(undici\.mine\) into/],
    'a symbol with the text of one of Node': ["Reflect.set(globalThis, Symbol('undici.globalDispatcher.2'), 1);", /leaked global Symbol\(undici/],
    'a prototype': ['Object.assign(Array.prototype, { leak: 1 });', /leaked builtin Array\.prototype\.leak into/],
    'a method of a prototype': ['Date.prototype.getTime = () => 5;', /leaked builtin Date\.prototype\.getTime into/],
    'a removed global': ["Reflect.deleteProperty(globalThis, 'structuredClone');", /leaked global structuredClone into/],
  };
  for (const [what, [code, name]] of Object.entries(PLANTED)) {
    const leaker = join(dir, '01-leak.test.ts');
    writeFileSync(leaker, `import { test } from 'node:test';\ntest('leaks', () => { ${code} });\n`);
    const { status, output } = runTestFiles(dir, [leaker, clean]);
    assert.notEqual(status, 0, what);
    assert.match(output, name, what);
  }
  // At the boundary the culprit is told and all is put back, so a third file is clean.
  const leaker = join(dir, '01-leak.test.ts'), third = join(dir, '03-clean.test.ts');
  writeFileSync(leaker, `import { test } from 'node:test';\ntest('leaks', () => { ${Object.values(PLANTED).map(([code]) => code).join(' ')} });\n`);
  writeFileSync(third, readFileSync(clean, 'utf8').replace('sees the real', 'also sees the real'));
  assert.match(runTestFiles(dir, [leaker, clean, third]).output, /ok \d+ - also sees the real builtins/);
});

test('what Node itself puts off until it is used, and a mock that its test takes back, are no leaks', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pure-sentinel-lazy-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const file = join(dir, '01-lazy.test.ts'), next = join(dir, '02-next.test.ts');
  writeFileSync(file, [
    "import { test } from 'node:test';", "test('looks at every global', async (t) => {",
    "  for (const key of Reflect.ownKeys(globalThis)) if (!/Storage$/.test(String(key))) Reflect.get(globalThis, key);",
    "  await (await fetch('data:,ok')).text();", "  t.mock.method(Date, 'now', () => 0); t.mock.timers.enable({ apis: ['setTimeout'] });", '});', '',
  ].join('\n'));
  writeFileSync(next, "import { test } from 'node:test';\ntest('next', () => {});\n");
  const { status, output } = runTestFiles(dir, [file, next]);
  assert.equal(status, 0, output);
  // Loading a file is enough for it.
  writeFileSync(file, "import { test } from 'node:test';\nvoid Response;\nvoid fetch;\ntest('looks as it loads', () => {});\n");
  const early = runTestFiles(dir, [file, next]);
  assert.equal(early.status, 0, early.output);
});
