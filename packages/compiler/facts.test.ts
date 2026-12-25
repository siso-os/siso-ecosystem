// What a statement reads, calls and writes, and when. Each line below is one statement and all that must be known about it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { kids, type Ast } from './ast.core.ts';
import { parser } from './bench/contenders.ts';
import { factsOf, memberPath, type Call, type Write } from './facts.core.ts';

const parse = parser();
function statement(code: string): Ast {
  const program = parse('a.tsx', `async function* around() { for (;;) { ${code} } }`);
  const inside = (node: Ast | null | undefined): Ast | null => kids(node?.['body'] as Ast, 'body')[0] ?? null;
  const loop = program === null ? null : inside(kids(program, 'body')[0]);
  const found = loop === null ? null : inside(loop);
  return found ?? assert.fail(`${code} does not parse`);
}

const call = ({ name, hook, later, bareStatement, on, inner }: Call): string =>
  [
    `${on === null ? '' : `${memberPath(on).path}.`}${name}()`,
    ...hook ? ['hook'] : [], ...later ? ['later'] : [], ...bareStatement ? ['alone'] : [], ...inner ? ['inner'] : [],
  ].join(' ');
const write = ({ root, member, direct, prop, later, inner }: Write): string =>
  [
    `${root}${member ? `${direct ? '' : '..'}.${prop}` : ''}`, ...!member && !direct ? ['?'] : [], ...later ? ['later'] : [], ...inner ? ['inner'] : [],
  ].join(' ');

/** The facts in one line: only those there are. */
function told(code: string): string {
  const { reads, captured, calls, writes, leaves, refReads } = factsOf(statement(code));
  const parts: Readonly<Record<string, readonly string[]>> = {
    reads: [...reads].map(([name, paths]) => ([...paths].join() === name ? name : `${name}{${[...paths].join(' ')}}`)),
    captured: [...captured], calls: calls.map(call), writes: writes.map(write), leaves: [...leaves], refs: [...refReads],
  };
  return Object.entries(parts).filter(([, items]) => items.length > 0).map(([what, items]) => `${what} ${items.join(', ')}`).join('; ');
}

const FACTS: readonly (readonly [code: string, facts: string])[] = [
  // Paths. A computed step ends one, and what it is computed from is read as well.
  ['a;', 'reads a'],
  ['a.b.c;', 'reads a{a.b.c a.b}'],
  ['a.b[i].c;', 'reads a{a.b}, i'],
  ['(a as any)?.b!.c;', 'reads a{a.b.c a.b}'],
  ['f().b.c;', 'reads f; calls f()'],
  ['a.current;', 'reads a{a.current}; refs a'],
  ["a['current'];", 'reads a'],
  ['() => a.current;', 'reads a{a.current}; captured a'],
  ['a.current.b;', 'reads a{a.current.b a.current}; refs a'],
  ['a; a.b;', 'reads a'],
  ['`${a} and ${b.c}`;', 'reads a, b{b.c}'],
  ['this.a;', ''],
  // Calls.
  ['f(a, ...b);', 'reads f, a, b; calls f() alone'],
  ['a.b.push(c);', 'reads a{a.b.push a.b}, c; calls a.b.push() alone'],
  ['a?.push(c);', 'reads a{a.push}, c; calls a.push() alone'],
  ['(f(a) as any);', 'reads f, a; calls f() alone'],
  ['x = f(a);', 'reads f, a; calls f(); writes x'],
  ['new Map(a);', 'reads Map, a; calls Map()'],
  ['useThing(a, () => b.c);', 'reads useThing, a, b{b.c}; captured b; calls useThing() hook alone'],
  ['React.useMemo(() => f(b), [b]);', 'reads React{React.useMemo}, f, b; captured f, b; calls React.useMemo() hook alone, f() later'],
  ['rows.map((row) => show(row, a));', 'reads rows{rows.map}, show, a; captured show, a; calls rows.map() alone inner, show() inner'],
  ['rows.map(function each(row) { return each(arguments, a); });', 'reads rows{rows.map}, a; captured a; calls rows.map() alone inner, each() inner'],
  ['(() => f(a))();', 'reads f, a; captured f, a; calls () alone, f()'],
  ['useThing(() => { g(() => h(a)); });', 'reads useThing, g, h, a; captured g, h, a; calls useThing() hook alone, g() later alone, h() later'],
  ['f(b)(a);', 'reads f, b, a; calls () alone, f()'],
  ['const on = () => f(a);', 'reads f, a; captured f, a; calls f() later'],
  ['f`${a}`;', 'reads f, a'],
  // Writes.
  ['a = b;', 'reads b; writes a'],
  ['a += b;', 'reads a, b; writes a'],
  ['a.b = c;', 'reads a{a.b}, c; writes a.b'],
  ['a.b.c = d;', 'reads a{a.b.c a.b}, d; writes a...c'],
  ['a[i] = c;', 'reads a, i, c; writes a.'],
  ['a.b ??= c;', 'reads a{a.b}, c; writes a.b'],
  ['a++;', 'reads a; writes a'],
  ['--a.b;', 'reads a{a.b}; writes a.b'],
  ['delete a.b;', 'reads a{a.b}; writes a.b'],
  ['!a;', 'reads a'],
  ['typeof a;', 'reads a'],
  ['[a, , b.c, ...d] = e;', 'reads b{b.c}, e; writes a, b.c, d'],
  ['[a = f(), [b.c = g]] = d;', 'reads f, g, b{b.c}, d; calls f(); writes a, b.c'],
  ['({ [k]: a, b: b.c, ...d } = e);', 'reads k, b{b.c}, e; writes a, b.c, d'],
  ['({ a, b: [c] } = d);', 'reads d; writes a, c'],
  ['() => { a = 1; b.c = 2; };', 'reads b{b.c}; captured a, b; writes a later, b.c later'],
  ['(a) => { a = 1; a.b = 2; };', 'writes a later inner, a.b later inner'],
  ['[[a = f()] = b] = c;', 'reads f, b, c; calls f(); writes a'],
  ['() => { [[a = f()] = b] = c; };', 'reads f, b, c; captured f, b, a, c; calls f() later; writes a later'],
  ['(([[a = f()] = b]) => a);', 'reads f, b; captured f, b; calls f() later'],
  ['() => { [a, b.c] = d; };', 'reads b{b.c}, d; captured a, b, d; writes a later, b.c later'],
  ['useEffect(() => { a.current = b; });', 'reads useEffect, a{a.current}, b; captured a, b; calls useEffect() hook alone; writes a.current later'],
  // What a function or a block declares is its own.
  ['(a, { b, [k]: c = d, ...e }, [f, , g = h], ...i) => a + b + c + e + f + g + i + z;', 'reads k, d, h, z; captured k, d, h, z'],
  ['() => { const a = 1; let b; function c() {} class D {} return [a, b, c, D, e]; };', 'reads e; captured e'],
  ['{ const a = b; use2(a); }', 'reads b, use2; calls use2() hook alone inner'],
  ['const { a = b, [c]: d, ...e } = f, g = h;', 'reads b, c, f, h'],
  ['function a(b) { return arguments[0] + a + c; }', 'reads a, c; captured a, c'],
  ['() => arguments[0];', 'reads arguments; captured arguments'],
  ['if (a) { const b = 1; f(b); } else c;', 'reads a, f, c; calls f() alone inner'],
  // Loops.
  ['for (let i = 0; i < n; i += step) f(i);', 'reads n, step, f; calls f() alone inner; writes i inner'],
  ['for (i = 0; i < n;) f(i);', 'reads i, n, f; calls f() alone; writes i'],
  ['for (const a of b) f(a);', 'reads b, f; calls f() alone inner'],
  ['for (const a in b) f(a);', 'reads b, f; calls f() alone inner'],
  ['for (a of b) f(a);', 'reads a, b, f; calls f() alone; writes a'],
  ['for (a.b in c);', 'reads a{a.b}, c; writes a.b'],
  ['while (a) { if (b) break; else continue; }', 'reads a, b'],
  ['label: while (a) break label;', 'reads a'],
  // Switch and try.
  ['switch (a) { case b: const c = 1; f(c); break; default: d; }', 'reads a, b, f, d; calls f() alone inner'],
  ['try { a; } catch (error) { f(error, b); } finally { c; }', 'reads a, f, b, c; calls f() alone inner'],
  ['try { a; } catch { b; }', 'reads a, b'],
  // Leaving.
  ['return a;', 'reads a; leaves ReturnStatement'],
  ['throw a;', 'reads a; leaves ThrowStatement'],
  ['await a;', 'reads a; leaves AwaitExpression'],
  ['yield a;', 'reads a; leaves YieldExpression'],
  ['() => { return a; };', 'reads a; captured a'],
  ['if (a) return;', 'reads a; leaves ReturnStatement'],
  // Objects and JSX.
  ['({ a, b: c, [d]: e, ...f, g() { return h; } });', 'reads a, c, d, e, f, h; captured h'],
  ['[a, , ...b];', 'reads a, b'],
  ['<Box a={b} {...c} d="e">text {f} <p>{g}</p></Box>;', 'reads Box, b, c, f, g'],
  ['<a.b.C />;', 'reads a'],
  ['<_x /> ;', 'reads _x'],
  ['<$x>{ }</$x>;', 'reads $x'],
  ['<><p on={() => a} /></>;', 'reads a; captured a'],
  ['() => { const Box = a; return <Box />; };', 'reads a; captured a'],
  ['import.meta.url;', ''],
  // Types say nothing.
  ['f<T>(a as B);', 'reads f, a; calls f() alone'],
  ['const a: B<typeof c> = d satisfies E;', 'reads d'],
  ['type A = typeof b;', ''],
  ['((a: B): C => a);', ''],
];

test('everything a statement does is seen, and nothing it does not do', () => {
  assert.deepEqual(FACTS.map(([code]) => [code, told(code)]), FACTS);
});
