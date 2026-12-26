// The two bench programs for React, run whole. brc, React's compiler, its port and React itself are the small stand-ins of fixtures/bench, so
// nothing is downloaded and every line that is printed can be known beforehand.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { installStandIns, smallBrc } from './fixtures/bench/small-brc.ts';

const box = mkdtempSync(join(tmpdir(), 'react-bins-test-'));
after(() => { rmSync(box, { recursive: true, force: true }); });
const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const DIFFERENTIAL = at('./bin/react-differential.ts');
const SPEED = at('./bin/react-speed.ts');
const STAND_INS = installStandIns(box);

function write(path: string, text: string, mode = 0o644): string {
  const to = join(box, path);
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, text, { mode });
  return to;
}

interface Ran { readonly code: unknown; readonly out: string; readonly err: string }
function run(bin: string, args: readonly string[]): Promise<Ran> {
  return new Promise((done) => {
    const env = { ...process.env, COMPILER_STAND_INS: STAND_INS, COMPILER_CLOCK: '1', TMPDIR: mkdtempSync(join(box, 'tmp-')) };
    execFile(process.execPath, ['--require', at('fixtures/bench/preload.cjs'), bin, ...args], { env, cwd: box }, (error, out, err) => {
      assert.deepEqual(readdirSync(env.TMPDIR), [], 'nothing is left behind');
      done({ code: error === null ? 0 : error.code, out: out.replaceAll(box, '<box>'), err });
    });
  });
}

const kept = parseJson(readFileSync(at('fixtures/react/brc-answers.json'), 'utf8'));
const answers = (Array.isArray(kept) ? kept : [])
  .map((pair: unknown): [string, string] => (Array.isArray(pair) ? [String(pair[0]), String(pair[1])] : ['', '']));

/** What brc makes of a component that draws one thing from some of its props. */
const memoized = (head: string, watch: readonly string[], drawn: string): string => `import { c as _c } from "react/compiler-runtime";
function ${head} {
  const $ = _c(${watch.length + 1});
  let t0;
  if (${watch.map((name, i) => `$[${i}] !== ${name}`).join(' || ')}) {
    t0 = ${drawn};
${watch.map((name, i) => `    $[${i}] = ${name};\n`).join('')}    $[${watch.length}] = t0;
  } else {
    t0 = $[${watch.length}];
  }
  return t0;
}
`;
const brief = (head: string, drawn: string): string => `function ${head} { return ${drawn}; }`;
const entry = (fn: string, rest: string): string => `\nexport const FIXTURE_ENTRYPOINT = { fn: ${fn}, ${rest} };\n`;

// React's own fixtures, one for each way an answer can turn out.
const HI = brief('Hi({ name })', '<p>hi {name}</p>');
const SHOWN = brief('Shown({ value })', '<p>{describe(value)}</p>');
const LOST = `import { useState } from 'react';\nexport ${HI}${entry('Hi', "params: [{ name: 'a' }]")}`;
const REACTS: Readonly<Record<string, string>> = {
  'as-react.js': `// babel, oxc: hi => ho\nexport ${HI}${entry('Hi', "params: [{ name: 'a' }]")}`,
  'broken.tsx': `// oxc: const word = => const word = missing +\nconst word = 'w';\nexport ${brief('Word()', '<p>{word}</p>')}${
    entry('Word', 'params: []')}`,
  'differs.tsx': `// oxc: once => twice, and at some length
export function Far({ n }: { n: number }) {
  return <p title="${'far '.repeat(20)}">{n > 1 ? 'once' : 'none'}</p>;
}${
    entry('Far', 'params: [], sequentialRenders: [{ n: 1 }, { n: 2 }]')}`,
  'folder/lost.tsx': LOST,
  'more.tsx': `// oxc: 2 => 3\nexport ${brief('More()', '<p />')}${entry('More', 'params: [], sequentialRenders: [{}, {}].slice(2 - 2)')}`,
  'no-entry.tsx': `export ${HI}\nexport const FIXTURE_ENTRYPOINT = null;\n`,
  'not-one.tsx': `export ${HI}\n`,
  'refused.tsx': `// babel, oxc: refuse\nexport ${brief('Klass()', '<p>{class { }.name}</p>')}${entry('Klass', 'params: []')}`,
  'shared.js': `import { describe } from 'shared-runtime';\nexport ${SHOWN}${entry('Shown', 'params: [{ value: [1] }]')}`,
  'stranger.js': `import { gone } from 'elsewhere';\nexport ${HI}${entry('Hi', 'params: [gone]')}`,
  'throws.tsx': `export function Bad({ n }) { if (n > 1) throw new Error('too many'); return <p>{n}</p>; }${
    entry('Bad', 'params: [], sequentialRenders: [{ n: 1 }, { n: 2 }]')}`,
};
const REACT_ROOT = 'react/compiler/packages';
for (const [name, text] of Object.entries(REACTS)) write(`${REACT_ROOT}/babel-plugin-react-compiler/src/__tests__/fixtures/compiler/${name}`, text);
write(`${REACT_ROOT}/snap/src/sprout/shared-runtime.ts`,
  'let asked = 0;\nexport const describe = (value: unknown): string => `${JSON.stringify(value)} ${asked += 1}`;\n');

// Files of an app: nothing they import is there, and brc's own program stops on this folder.
const CARD = 'Card({ title, onPick })';
const BUTTON = '<Button title={title} onClick={onPick} />';
const PROPS = '{ onPick, open, isOpen, maxCount, rows, children, className, ref, name = 1 }';
const TOLD = "[onPick('x'), open, isOpen, maxCount, rows, children, className, ref, name].join(' ')";
const APP: Readonly<Record<string, string>> = {
  'card.tsx': `import { Button } from './ui/button';\nexport ${brief(CARD, BUTTON)}\nexport const Size = 5;\n`,
  'first.tsx': `// oxc: before => after\nexport const First = (${PROPS}) => <p>before {${TOLD}}</p>;\n`,
  'huge.tsx': `// ${'x'.repeat(200_000)}\nexport const Huge = () => <p />;\n`,
  'last.tsx': `// oxc: before => after\nexport function Last(${PROPS} = {}) { return <p>{name === 'name2' ? \`before \${${TOLD}}\` : ''}</p>; }\n`,
  'names.tsx': `// oxc: before => after\nimport { Menu, cn } from './parts/menu';\nconst Icon = require('./parts/icon').default;
export const Names = forwardRef((props, ref) => <Menu.Item kind={cn('a', props.className)} props={props}><Icon />before</Menu.Item>);
import { forwardRef, useState } from 'react';\nexport const useNames = () => useState(1);\n`,
  'nothing.tsx': 'export const sum = (a: number, b: number) => a + b;\n',
  'refused.tsx': `export function Rest({ size, ...rest }) { return <p {...rest}>{size}</p>; }\nexport default function Main() { return <p />; }\n`,
};
for (const [name, text] of Object.entries(APP)) write(`app stops/${name}`, text);

// An app that oxc does right by, but for a file it will not take.
write('agrees/card.tsx', APP['card.tsx'] ?? '');
write('agrees/refused.tsx', `// oxc: refuse\nexport ${brief('Klass()', '<p />')}\n`);

// Three that go wrong in their own way: one that loops for ever, one that is never the same twice, and one that comes after.
const LOOP = brief('Loop({ to })', '<p>{count(to)}</p>');
const ENTRY = "params: [{ name: 'a' }]";
const WRONG: Readonly<Record<string, string>> = {
  'loops.tsx': `// oxc: n < to => true\nconst count = (to: number) => { let n = 0; while (n < to) n += 1; return n; };
export ${LOOP}${entry('Loop', 'params: [{ to: 3 }]')}`,
  'never-the-same.tsx': `globalThis.turn = (globalThis.turn ?? 0) + 1;\nexport ${HI}${entry('Hi', 'params: [{ name: `n${globalThis.turn}` }]')}`,
  'normal.tsx': `queueMicrotask(() => { throw new Error('Should not already be working.'); });
void Promise.reject(new Error('nobody waits'));\nexport ${HI}${entry('Hi', ENTRY)}`,
};
for (const [name, text] of Object.entries(WRONG)) write(`wrong/compiler/packages/babel-plugin-react-compiler/src/__tests__/fixtures/compiler/${name}`, text);
write('wrong/compiler/packages/snap/src/sprout/shared-runtime.ts', '');
write('stray/stray.tsx', `queueMicrotask(() => { throw new Error('Should not already be working.'); });\nexport ${brief('One()', '<p />')}\n`);

answers.push(
  [`${HI}\n`, memoized('Hi({ name })', ['name'], '<p>hi {name}</p>')],
  [`${LOOP}\n`, memoized('Loop({ to })', ['to'], '<p>{count(to)}</p>')],
  [`${brief(CARD, BUTTON)}\n`, memoized(CARD, ['title', 'onPick'], BUTTON)],
  [LOST, `import { useState } from 'react';\n${HI}\nconst FIXTURE_ENTRYPOINT = { fn: Hi, params: [{ name: 'a' }] };\n`],
  [REACTS['shared.js'] ?? '', 'export function ('],
  [REACTS['more.tsx'] ?? '', REACTS['more.tsx'] ?? ''],
);

const native = write('native', `#!/bin/sh
if [ "$3" = --out ]; then
  case "$2" in *stops*) printf 'it stopped\\nhalf way\\n' >&2; exit 4;; esac
  cd "$2" && for f in $(find . -name '*.[jt]s*'); do
    mkdir -p "$4/$(dirname "$f")"
    cp "$f" "$4/$(echo "$f" | sed 's/differs.tsx$/differs.js/; s/more.tsx$/more.jsx/')"
  done
  rm -f "$4/refused.tsx"
  exit 0
fi
if [ "$1" = bench-corpus ]; then seq 1 12; exit 5; fi
case "$2" in *refused*) exit 1;; esac
cat "$2"
`, 0o755);
const wasm = join(box, 'brc.wasm');
writeFileSync(wasm, smallBrc(answers));


/** What a program prints, kept beside its stand-ins and read by a person before it was. */
const printed = (name: string): string => readFileSync(at(`fixtures/bench/${name}.txt`), 'utf8');
const differential = (...args: readonly string[]): Promise<Ran> => run(DIFFERENTIAL, ['--wasm', wasm, '--own-build', ...args]);
const speed = (...args: readonly string[]): Promise<Ran> => run(SPEED, ['--wasm', wasm, ...args]);

// All at once: each is a program of its own, and one of them waits for a component that never comes back.
const [all, wrong, stray, unpinned, nothing, quick, still, ...without] = await Promise.all([
  differential('--native', native, '--react', join(box, 'react'), '--real', join(box, 'app stops'), '--out', join(box, 'report.json')),
  differential('--react', join(box, 'wrong'), '--patience', '1000', '--show', '1', '--record', join(box, 'heard.json')),
  differential('--real', join(box, 'stray')),
  run(DIFFERENTIAL, ['--wasm', wasm]),
  run(DIFFERENTIAL, ['--record', join(box, 'never.json')]),
  speed('--own-build', '--native', native, '--rounds', '4', '--out', join(box, 'speed.json'), join(box, 'app stops'), join(box, 'wrong')),
  speed('--own-build'),
  run(DIFFERENTIAL, ['--real', join(box, 'agrees'), '--out', join(box, 'without.json')]),
  run(DIFFERENTIAL, ['--react', join(box, 'react')]),
  run(DIFFERENTIAL, ['--native', native]),
  run(DIFFERENTIAL, ['--own-build']),
]);

test('every way an answer can turn out is told apart, and counted', () => {
  assert.equal(all.out, printed('react-differential'));
  assert.deepEqual({ code: all.code, err: all.err }, { code: 0, err: '' });
  const report = parseJson(readFileSync(join(box, 'report.json'), 'utf8'));
  assert.ok(isRecord(report));
  assert.deepEqual(Object.keys(report), ['native equals wasm: react', 'our cases', 'native equals wasm: compiler', "React's own fixtures",
    'native equals wasm: app stops', 'real code: app stops']);
  assert.deepEqual(report['native equals wasm: app stops'], { equal: 1, all: 6, stopped: 1 });
  const none = { same: 0, 'as React': 0, differs: 0, broken: 0, refused: 0 };
  assert.deepEqual(report['real code: app stops'], {
    told: 5, components: 5, drawn: 5,
    lanes: {
      babel: { ...none, same: 5 }, 'brc.wasm': { ...none, refused: 5 }, 'brc native': { ...none, same: 4, refused: 1 },
      'guard, by brc': { ...none, same: 1 }, oxc: { ...none, same: 2, differs: 3 }, 'guard, by oxc': { ...none, same: 1, differs: 3 },
    },
    by: { brc: 1, oxc: 4 }, reasons: { 'brc gave up (-1)': 4 }, draws: { source: 5, babel: 5, 'brc native': 5, guard: 4, oxc: 5 },
  });
});

test('an answer that got past the guard and tells another story ends it with 1, and a drawing that never ends does not end it', () => {
  assert.equal(wrong.out, printed('react-differential-wrong'));
  assert.deepEqual({ code: wrong.code, err: wrong.err }, { code: 1, err: '' });
  const heard = parseJson(readFileSync(join(box, 'heard.json'), 'utf8'));
  // Our own cases, as brc-guard.test.ts replays them: what brc was asked, and what it said.
  assert.deepEqual(heard, kept);
});

test('a mistake of the program itself is not taken for a story', () => {
  assert.deepEqual([stray.code, unpinned.code, nothing.code, still.code], [3, 1, 1, 1]);
  assert.match(stray.err, /^Error: Should not already be working\.\n/);
  assert.match(unpinned.err, /Error: brc\.wasm is \w{64}, not the pinned/);
  for (const each of [nothing, ...without.slice(2)]) {
    assert.equal(each.code, 1);
    assert.match(each.err, /Error: --own-build, --native and --record are about brc: they need --wasm <brc\.wasm>/);
  }
  assert.match(still.err, /Error: --wasm <brc\.wasm> and at least one directory are needed/);
});

test('without brc it is oxc that is judged: against the source, and against what React makes of it', () => {
  const [agrees, differs] = without;
  assert.deepEqual({ code: agrees?.code, err: agrees?.err }, { code: 0, err: '' });
  assert.equal(agrees?.out.slice(agrees.out.indexOf('== real code')), [
    '== real code: agrees: 2 files with something to draw (of 2), 2 components, 2 drawn without an error',
    '  babel              same 2  as React 0  differs 0  broken 0  refused 0',
    '  oxc                same 1  as React 0  differs 0  broken 0  refused 1',
    '  in the files oxc answered, imported components were drawn this often: source 5, babel 5, oxc 5',
    '  [oxc] refused.tsx: refused:   oxc would not take it',
    '',
    "PASS: every answer oxc gave told the story of the source, or of React's own compiler.",
    '',
  ].join('\n'));
  assert.doesNotMatch(agrees.out, /brc|guard/);
  const report = parseJson(readFileSync(join(box, 'without.json'), 'utf8'));
  assert.ok(isRecord(report));
  assert.deepEqual(Object.keys(report), ['our cases', 'real code: agrees']);
  // One that told another story and one that did not run. The one that says what React's own compiler says, and the one it refused, are no mistakes.
  assert.deepEqual({ code: differs?.code, err: differs?.err }, { code: 1, err: '' });
  assert.match(differs?.out ?? '', /\n {2}oxc +same 4 {2}as React 1 {2}differs 1 {2}broken 1 {2}refused 1\n/);
  assert.match(differs?.out ?? '', /\nFAIL: 2 answers from oxc told another story, or did not run\.\n$/);
});

test('the time each compiler takes, by a clock that is the same every time', () => {
  assert.equal(quick.out, printed('react-speed'));
  assert.deepEqual({ code: quick.code, err: quick.err }, { code: 0, err: '' });
  const report = parseJson(readFileSync(join(box, 'speed.json'), 'utf8'));
  assert.ok(isRecord(report));
  assert.deepEqual(Object.keys(report), ['app stops', 'wrong']);
  assert.ok(isRecord(report['wrong']) && Array.isArray(report['wrong']['rows']));
  const { rows, ...rest } = report['wrong'];
  assert.deepEqual(rest, { files: 3, nothing: 0, byBrc: 3, rounds: 4 });
  assert.deepEqual(rows[1], { name: 'oxc', note: 'oxc-transform-react, the same compiler ported to Rust', p50: 13, p95: 13, cpu: 6, hits: 9, failed: 0 });
});
