// The guard, against what brc 0.4.0 really said. The answers in fixtures/react/brc-answers.json were kept by
// `bin/react-differential.ts --record`, which also draws every case; a brief that changed is not among them and says so here.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { isAst, type Ast } from './ast.core.ts';
import { compileReactFast, loadBrc, type Compiler, type Fast } from './index.ts';

const cases = new URL('fixtures/react/', import.meta.url);
// Kept as .tsx.txt: they are cases for a compiler, not code of this repo, so none of its own checks reads them as such.
const read = (name: string): string => readFileSync(new URL(name.endsWith('.tsx') ? `${name}.txt` : name, cases), 'utf8');
const files = readdirSync(cases).filter((name) => name.endsWith('.tsx.txt')).map((name) => name.slice(0, -'.txt'.length)).toSorted();

const kept = parseJson(read('brc-answers.json'));
const answers = new Map((Array.isArray(kept) ? kept : []).map((pair: unknown) => (Array.isArray(pair) ? [String(pair[0]), String(pair[1])] : ['', ''])));
const brc = (brief: string): string => {
  const said = answers.get(brief);
  if (said === undefined) throw new Error(`brc was never asked this; run react-differential.ts --record\n${brief}`);
  return said;
};

// The parser knip already brings: the one the bench and every caller use.
const need = createRequire(createRequire(import.meta.url).resolve('knip'));
const parser: unknown = need('oxc-parser');
function parse(file: string, source: string): Ast | null {
  const parseSync = isRecord(parser) ? parser['parseSync'] : null;
  const result: unknown = typeof parseSync === 'function' ? parseSync(file, source, { preserveParens: false }) : null;
  if (!isRecord(result) || !Array.isArray(result['errors'])) throw new Error('oxc-parser gave no result');
  return result['errors'].length === 0 && isAst(result['program']) ? result['program'] : null;
}
const babel: Compiler = { name: 'babel', compile: (_file, source) => `/* babel */${source}` };
const compile = (file: string, said: (brief: string) => string = brc): Fast => compileReactFast(file, read(file), { brc: said, parse, fallbacks: [babel] });

/** Why brc's answer was turned down, for each case where it was. */
const TURNED_DOWN: Readonly<Record<string, string>> = {
  '01-try-catch.tsx': 'Parsed: try/catch',
  '04-mutates-props.tsx': 'Grows: ExpressionStatement became ReturnStatement',
  '05-alias-across-branches.tsx': 'Alias: a memo guard reads t3 but does not watch it',
  '08-effect-and-memo.tsx': 'Counter: a value the author kept is now made again when count changes',
  '22-brackets.tsx': 'Sums: UnaryExpression became BinaryExpression',
  '24-switch.tsx': 'Icon: switch',
  '29-loops.tsx': 'Sum: for..in',
  '30-local-mutation.tsx': 'Groups: push() runs for what it does, and a memo guard would skip it',
  '31-logical-assignment.tsx': 'the output is not a program',
  '35-kept-callback.tsx': 'Loads: a value the author kept is now made again when query changes',
};

test('brc keeps 19 of the 29 hard cases, and the other ten go to the next compiler with a reason', () => {
  assert.equal(files.length, 29);
  for (const file of files) {
    const { by, why, code } = compile(file);
    const reason = TURNED_DOWN[file] ?? null;
    assert.deepEqual({ file, by, why }, { file, by: reason === null ? 'brc' : 'babel', why: reason });
    if (reason === null) assert.match(code, /^(?:'use client';\s*)?import \{ c as _c \} from "react\/compiler-runtime";/);
    else assert.equal(code, `/* babel */${read(file)}`);
  }
});

/** One small lie at a time, told wherever it fits. */
const LIES: readonly (readonly [string, RegExp, string])[] = [
  ['a dependency forgotten', /\$\[\d+\] !== [\w.?]+ \|\| /g, ''],
  ['a guard that is always shut', /if \(\$\[\d+\] !== [^)]*\) \{/g, 'if (false) {'],
  ['a guard turned round', / !== /g, ' === '],
  ['a value that is never kept', /\$\[\d+\] = t\d+;/g, ''],
  ['another slot', /\$\[1\]/g, '$[0]'],
  ['too few slots', /_c\((\d+)\)/g, '_c(1)'],
  ['another number', /(?<![\w$[(])\d+(?![\w\])])/g, '41'],
  ['another word', /"(?!react)[^"\n]+"/g, '"lie"'],
  ['another string', /'[^'\n]+'/g, "'lie'"],
  ['an operator', / \+ /g, ' - '],
  ['a question', / \? /g, ' && 0 ? '],
  ['a missing not', /!(?=[\w(])/g, ''],
  ['an optional chain cut', /\?\./g, '.'],
  ['a tag', /<p/g, '<b'],
  ['a return of nothing', /return [^;]+;/g, 'return null;'],
  ['another name', /(?<![\w$])[a-zA-Z_][\w$]*/g, 'lie'],
];

test('no lie put into an answer of brc is believed', () => {
  let told = 0;
  for (const file of files.filter((name) => TURNED_DOWN[name] === undefined)) {
    const honest = compile(file).code;
    for (const [lie, find, put] of LIES) {
      let heard = '';
      compile(file, (brief) => {
        heard = brc(brief);
        return heard;
      });
      for (const { index, 0: found } of heard.matchAll(find)) {
        const text = heard.slice(0, index) + put + heard.slice(index + found.length);
        if (text === heard || heard.startsWith('import', heard.lastIndexOf('\n', index) + 1)) continue;
        const { by, code } = compile(file, () => text);
        told += 1;
        // An answer may be taken only when the lie did not change what comes out.
        assert.ok(by !== 'brc' || code === honest, `${file}: ${lie} (${found} at ${index}) was believed:\n${code}`);
      }
    }
  }
  assert.ok(told > 1200, `only ${told} lies were told`);
});

test('what brc cannot do is never asked of it', () => {
  const never = (): string => assert.fail('brc was asked');
  const ask = (source: string): Fast => compileReactFast('a.tsx', source, { brc: never, parse, fallbacks: [babel] });
  assert.deepEqual(ask('export const a = 1;\n'), { code: 'export const a = 1;\n', by: 'none', why: null, components: 0 });
  for (const [body, why] of [
    ['try { go(); } catch {} return <p />;', 'try/catch'],
    ['label: for (const a of b) { continue label; } return <p />;', 'label'],
    ['class A {} return <p title={A.name} />;', 'class'],
  ] as const) {
    const { by, why: said } = ask(`export function One() { ${body} }\n`);
    assert.equal(by, 'babel');
    assert.match(said ?? '', new RegExp(`^One: .*${why}`));
  }
  assert.equal(ask('export function One( { return <p />; }\n').why, 'the source does not parse');
  assert.equal(ask("'use no memo';\nexport function One({ a }) { return <p>{a}</p>; }\n").by, 'babel');
});

test('when no compiler can take a file, every reason is kept', () => {
  const broken = (name: string): Compiler => ({ name, compile: () => { throw new Error(`${name} gave up`); } });
  assert.throws(
    () => compileReactFast('a.tsx', read('01-try-catch.tsx'), { brc, parse, fallbacks: [broken('oxc'), broken('babel')] }),
    (error) => error instanceof AggregateError && /try\/catch, and no other compiler could take it/.test(error.message)
      && error.errors.map((each: unknown) => (each instanceof Error ? each.message : '')).join() === 'oxc gave up,babel gave up',
  );
  assert.throws(() => loadBrc(new Uint8Array([0, 97, 115, 109])), /not the pinned/);
});
