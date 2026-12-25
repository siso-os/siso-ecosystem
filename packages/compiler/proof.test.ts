// The proof, one rule at a time: a component, what a compiler might have made of it, and why that is believed or not. The outputs are written by
// hand, because brc does not make most of these mistakes; the proof must not depend on that.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parser } from './bench/contenders.ts';
import { compileReactFast } from './index.ts';

const parse = parser();
const IMPORTS = "import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';\n";
const YES = 'proven';
function judged(source: string, output: string, imports = IMPORTS): string {
  const { by, why } = compileReactFast('a.tsx', `${imports}${source}\n`, { brc: () => output, parse, fallbacks: [{ name: 'next', compile: () => '' }] });
  return by === 'brc' ? YES : (why ?? by).replace(/^\w+: /, '');
}

/** One memo guard: `name` is worked out by `make` when one of `deps` changed, and kept in the slot after them. */
function keep(from: number, deps: readonly string[], name: string, make: string): string {
  const test = deps.length === 0 ? `$[${from}] === Symbol.for("react.memo_cache_sentinel")` : deps.map((dep, i) => `$[${from + i}] !== ${dep}`).join(' || ');
  const at = from + deps.length;
  return `let ${name}; if (${test}) { ${make} ${deps.map((dep, i) => `$[${from + i}] = ${dep};`).join(' ')} $[${at}] = ${name}; } else { ${name} = $[${at}]; }`;
}

/** A name for the rule, the component's parameters and body, the body a compiler gave it, and the answer. */
type Rule = readonly [params: string, source: string, output: string, answer: string];
const answers = (rules: readonly Rule[]): readonly Rule[] =>
  rules.map(([params, source, output]) => {
    const made = `function A(${params}) { const $ = _c(9); ${output} }`;
    return [params, source, output, judged(`function A(${params}) { ${source} }`, made)];
  });

const PAGE = 'return <p>{x}</p>;';
const SAFE: readonly Rule[] = [
  // What a guard may skip: a value made from what it watches.
  ['{ a }', 'const x = [a]; return <p>{x}</p>;', `${keep(0, ['a'], 'x', 'x = [a];')} ${PAGE}`, YES],
  ['{ a, b }', 'const x = [a, b]; return <p>{x}</p>;', `${keep(0, ['a'], 'x', 'x = [a, b];')} ${PAGE}`, 'a memo guard reads b but does not watch it'],
  ['p', 'const x = [p.a.b]; return <p>{x}</p>;', `${keep(0, ['p.a'], 'x', 'x = [p.a.b];')} ${PAGE}`, YES],
  ['p', 'const x = [p.ab]; return <p>{x}</p>;', `${keep(0, ['p.a'], 'x', 'x = [p.ab];')} ${PAGE}`, 'a memo guard reads p.ab but does not watch it'],
  ['p', 'const x = [p.a.b]; return <p>{x}</p>;',
    `${keep(0, ['p.a.b'], 'x', 'x = [p.a.b];')} ${PAGE}`, 'a memo guard looks inside a value that may not be there'],
  ['{ a }', 'const x = [a, zone]; return <p>{x}</p>;',
    `${keep(0, ['a', 'zone'], 'x', 'x = [a, zone];')} ${PAGE}`, "a memo guard watches zone, which is not the component's"],
  ['{ a }', 'const x = [a, zone]; return <p>{x}</p>;', `${keep(0, ['a'], 'x', 'x = [a, zone];')} ${PAGE}`, YES],
  ['', 'const x = [arguments[0]]; return <p>{x}</p>;', `${keep(0, [], 'x', 'x = [arguments[0]];')} ${PAGE}`, 'arguments is read behind a memo guard'],
  // Not the same twice, or not only a value.
  ['', 'const x = [Date.now()]; return <p>{x}</p>;', `${keep(0, [], 'x', 'x = [Date.now()];')} ${PAGE}`, 'Date.now would be kept from an earlier render'],
  ['', 'const x = new Date(); return <p>{x}</p>;', `${keep(0, [], 'x', 'x = new Date();')} ${PAGE}`, 'Date would be kept from an earlier render'],
  ['{ a }', 'const x = new Date(a); return <p>{x}</p>;', `${keep(0, ['a'], 'x', 'x = new Date(a);')} ${PAGE}`, YES],
  ['{ a }', 'const x = useThing(a); return <p>{x}</p>;', `${keep(0, ['a'], 'x', 'x = useThing(a);')} ${PAGE}`, 'the hook useThing is behind a memo guard'],
  ['{ a }', 'const x = [a]; log(a); return <p>{x}</p>;',
    `${keep(0, ['a'], 'x', 'x = [a]; log(a);')} ${PAGE}`, 'log() runs for what it does, and a memo guard would skip it'],
  ['{ a }', 'const x = [a]; log(a); return <p>{x}</p>;', `${keep(0, ['a'], 'x', 'x = [a];')} log(a); ${PAGE}`, YES],
  ['{ a }', 'const x = []; x.push(a); return <p>{x}</p>;', `${keep(0, ['a'], 'x', 'x = []; x.push(a);')} ${PAGE}`, YES],
  ['{ a }', 'const x = []; x.push(a); return <p>{x}</p>;',
    `${keep(0, [], 'x', 'x = [];')} x.push(a); ${PAGE}`, 'push() could change x, which is kept from an earlier render'],
  ['{ a }', 'const x = []; x.push(a); return <p>{x}</p>;', `${keep(0, [], 'x', 'x = [];')} x.join(a); ${PAGE}`, 'name changed'],
  // A value kept from an earlier render must not be changed by a later step.
  ['{ a, b }', 'const x = [a]; const y = mix(x, b); return <p>{x}{y}</p>;',
    `${keep(0, ['a'], 'x', 'x = [a];')} ${keep(2, ['x', 'b'], 'y', 'y = mix(x, b);')} return <p>{x}{y}</p>;`,
    'mix() could change x, which is kept from an earlier render'],
  ['{ a }', 'const x = [a]; const y = mix(x); return <p>{x}{y}</p>;',
    `${keep(0, ['a'], 'x', 'x = [a];')} ${keep(2, ['x'], 'y', 'y = mix(x);')} return <p>{x}{y}</p>;`, YES],
  ['{ a }', 'const x = [a]; const y = mix(x); return <p>{x}{y}</p>;',
    `${keep(0, ['a'], 'x', 'x = [a];')} const y = mix(x); return <p>{x}{y}</p>;`, 'mix() could change x, which is kept from an earlier render'],
  ['{ a, b }', 'const x = [a]; const y = x.concat(b); return <p>{x}{y}</p>;',
    `${keep(0, ['a'], 'x', 'x = [a];')} ${keep(2, ['x', 'b'], 'y', 'y = x.concat(b);')} return <p>{x}{y}</p>;`, YES],
  ['{ a, b }', 'const x = [a]; const y = b ? x : null; mix(y); return <p>{x}</p>;',
    `${keep(0, ['a'], 'x', 'x = [a];')} const y = b ? x : null; mix(y); ${PAGE}`, 'mix() could change x, which is kept from an earlier render'],
  ['{ a, b }', 'const x = [a]; const y = x.length; mix(y); return <p>{x}</p>;', `${keep(0, ['a'], 'x', 'x = [a];')} const y = x.length; mix(y); ${PAGE}`, YES],
  ['{ a, b }', 'const x = [a]; const y = new Map(x); return <p>{x}{y}</p>;',
    `${keep(0, ['a'], 'x', 'x = [a];')} const y = new Map(x); return <p>{x}{y}</p>;`, YES],
  ['{ a, b }', 'const x = [a]; const y = new Mixer(x); return <p>{x}{y}</p>;',
    `${keep(0, ['a'], 'x', 'x = [a];')} const y = new Mixer(x); return <p>{x}{y}</p>;`,
    'Mixer() could change x, which is kept from an earlier render'],
  // Writes.
  ['{ a }', 'count = a; return <p>{a}</p>;', 'count = a; return <p>{a}</p>;', 'count is written to while rendering'],
  ['{ a }', 'const x = {}; x.a = a; return <p>{x}</p>;', `${keep(0, ['a'], 'x', 'x = {}; x.a = a;')} ${PAGE}`, YES],
  ['{ a }', 'const x = {}; x.a = a; return <p>{x}</p>;', `${keep(0, [], 'x', 'x = {};')} x.a = a; ${PAGE}`, 'x is changed outside the step that made it'],
  ['{ a }', 'const x = {}; [x.a] = a; return <p>{x}</p>;', `${keep(0, [], 'x', 'x = {};')} [x.a] = a; ${PAGE}`, 'x is changed outside the step that made it'],
  ['{ a }', 'a.b = 1; return <p>{a}</p>;', 'a.b = 1; return <p>{a}</p>;', 'a is changed while rendering'],
  ['{ a }', 'const x = {}; const y = () => { x.a = 1; }; return <p on={y}>{a}</p>;',
    `${keep(0, [], 'x', 'x = {};')} ${keep(1, [], 'y', 'y = () => { x.a = 1; };')} return <p on={y}>{a}</p>;`, 'x is changed after the render'],
  ['{ a }', 'const x = useRef(a); const y = () => { x.current = 1; }; return <p on={y} />;',
    `const x = useRef(a); ${keep(0, [], 'y', 'y = () => { x.current = 1; };')} return <p on={y} />;`, YES],
  ['{ a }', 'const x = { current: a }; const y = () => { x.current = 1; }; return <p on={y} />;',
    `${keep(0, ['a'], 'x', 'x = { current: a };')} ${keep(2, ['x'], 'y', 'y = () => { x.current = 1; };')} return <p on={y} />;`, YES],
  ['{ a }', 'let x = 1; const y = () => { x = 2; }; return <p on={y}>{x}</p>;',
    'let x = 1; const y = () => { x = 2; }; return <p on={y}>{x}</p>;', 'x is written to after the render'],
  ['{ a }', 'let x = 1; if (a) x = 2; return <p>{x}</p>;', 'let x = 1; if (a) { x = 2; } return <p>{x}</p>;', YES],
  ['{ a }', 'let x = 1; if (a) x = 2; const y = [x]; return <p>{y}</p>;',
    `let x = 1; if (a) { x = 2; } ${keep(0, ['x'], 'y', 'y = [x];')} return <p>{y}</p>;`, YES],
  ['{ a }', 'let x = 1; const y = [x]; if (a) x = 2; return <p>{y}{x}</p>;',
    `let x = 1; ${keep(0, ['x'], 'y', 'y = [x];')} if (a) { x = 2; } return <p>{y}{x}</p>;`, 'x is written to after a memo guard looked at it'],
  ['{ a }', 'let x = 1; const y = () => x; if (a) x = 2; return <p on={y}>{x}</p>;',
    'let x = 1; const y = () => x; if (a) { x = 2; } return <p on={y}>{x}</p>;', 'a function holds x, which is written to later'],
  // Refs, and names before their time.
  ['{ a }', 'const x = useRef(a); return <p>{x.current}</p>;', 'const x = useRef(a); return <p>{x.current}</p>;', 'a ref is read while rendering'],
  ['{ a }', 'const x = [y]; const y = 1; return <p>{x}{y}</p>;',
    `${keep(0, [], 'x', 'x = [y];')} const y = 1; return <p>{x}{y}</p>;`, 'y is used before it has a value'],
  ['{ a }', 'const x = () => y; const y = [a]; return <p on={x}>{y}</p>;',
    `const x = () => y; ${keep(0, ['a'], 'y', 'y = [a];')} return <p on={x}>{y}</p>;`, YES],
  ['{ a }', 'const x = [a]; const y = [x]; return <p>{x}{y}</p>;',
    `${keep(0, ['a'], 'y', 'const x = [a]; y = [x];')} return <p>{x}{y}</p>;`, 'x never leaves its memo guard'],
  ['{ a }', 'const x = [a]; const y = [x]; return <p>{y}</p>;', `${keep(0, ['a'], 'y', 'const x = [a]; y = [x];')} return <p>{y}</p>;`, YES],
  // What a guard may watch.
  ['{ a }', 'const x = [a]; const y = [x]; return <p>{y}</p>;',
    `${keep(0, ['a'], 'x', 'x = [a];')} ${keep(2, ['x.b'], 'y', 'y = [x];')} return <p>{y}</p>;`,
    'a memo guard looks inside a value that may not be there'],
  ['{ a }', 'const x = [a]; const y = [x.b]; return <p>{y}</p>;',
    `${keep(0, ['a'], 'x', 'x = [a];')} ${keep(2, ['x.b'], 'y', 'y = [x.b];')} return <p>{y}</p>;`,
    'a memo guard looks inside a value that may not be there'],
  ['{ a }', 'const x = [a]; const y = [x]; return <p>{x}{y}</p>;',
    `${keep(0, ['a', 'y'], 'x', 'x = [a];')} ${keep(3, ['x'], 'y', 'y = [x];')} return <p>{x}{y}</p>;`,
    'a memo guard watches y before it has a value'],
  // Hooks that hand back the same thing every time need no watching, if they are React's.
  ['{ a }', 'const [x, set] = useState(a); const y = () => set(1); return <p on={y}>{x}</p>;',
    `const t0 = useState(a); const x = t0[0]; const set = t0[1]; ${keep(0, [], 'y', 'y = () => set(1);')} return <p on={y}>{x}</p>;`, YES],
  ['{ a }', 'const [x, set] = useState(a); const y = () => set(x); return <p on={y}>{x}</p>;',
    `const t0 = useState(a); const x = t0[0]; const set = t0[1]; ${keep(0, [], 'y', 'y = () => set(x);')} return <p on={y}>{x}</p>;`,
    'a memo guard reads x but does not watch it'],
  ['{ a }', 'const [x, set] = useMine(a); return <p on={set}>{x}</p>;',
    'const t0 = useMine(a); const x = t0[0]; const set = t0[1]; return <p on={set}>{x}</p>;', YES],
  ['{ a }', 'const [x, set] = useMine(a); return <p on={set}>{x}</p>;',
    'const [...t0] = useMine(a); const x = t0[0]; const set = t0[1]; return <p on={set}>{x}</p>;', YES],
  ['{ a }', 'const x = 1; const y = [x]; return <p>{y}{a}</p>;', `const x = 1; ${keep(0, [], 'y', 'y = [x];')} return <p>{y}{a}</p>;`, YES],
  ['{ a }', 'const x = pick(); const y = [x]; return <p>{y}{a}</p>;', `const x = pick(); ${keep(0, [], 'y', 'y = [x];')} return <p>{y}{a}</p>;`, YES],
  ['{ a }', 'const x = Math.random(); const y = [x]; return <p>{y}{a}</p>;',
    `const x = Math.random(); ${keep(0, [], 'y', 'y = [x];')} return <p>{y}{a}</p>;`, 'a memo guard reads x but does not watch it'],
  // What the author asked to keep, for as long as they asked.
  ['{ a, b }', 'const x = useMemo(() => [a], [a]); return <p>{x}{b}</p>;', `${keep(0, ['a'], 'x', 'x = [a];')} return <p>{x}{b}</p>;`, YES],
  ['{ a, b }', 'const x = useMemo(() => [a], [a]); return <p>{x}{b}</p>;',
    `${keep(0, ['a', 'b'], 'x', 'x = [a];')} return <p>{x}{b}</p>;`, 'a value the author kept is now made again when b changes'],
  ['{ a, b }', 'const x = useMemo(() => [a], [a]); return <p>{x}{b}</p>;',
    'const x = [a]; return <p>{x}{b}</p>;', 'a value the author kept is made on every render'],
  ['{ a, b }', 'const x = useMemo(() => a + 1, [a]); return <p>{x}{b}</p>;', 'const x = a + 1; return <p>{x}{b}</p>;', YES],
  ['{ a, b }', 'const x = useMemo(() => a ? 1 : -1, [a]); return <p>{x}{b}</p>;', 'const x = a ? 1 : -1; return <p>{x}{b}</p>;', YES],
  ['{ a, b }', 'const x = useMemo(() => a ? 1 : b, [a, b]); return <p>{x}{b}</p>;',
    'const x = a ? 1 : b; return <p>{x}{b}</p>;', 'a value the author kept is made on every render'],
  ['{ a, b }', 'const x = useMemo(() => [a, b], [a]); return <p>{x}</p>;',
    `${keep(0, ['a', 'b'], 'x', 'x = [a, b];')} return <p>{x}</p>;`, "the author's useMemo leaves out b"],
  ['{ a, b }', 'const x = useMemo(() => [a], [f(a)]); return <p>{x}</p>;',
    `${keep(0, ['a'], 'x', 'x = [a];')} return <p>{x}</p>;`, 'a useMemo watches something that is not a path'],
  ['{ a, b }', 'const x = useMemo(() => { const q = [a]; return { q }; }, [a]); return <p>{x}{b}</p>;',
    `${keep(0, ['a'], 'x', 'const q = [a]; x = { q };')} return <p>{x}{b}</p>;`, YES],
  ['{ a, b }', 'const x = useMemo(() => { log(a); return [a]; }, [a]); return <p>{x}{b}</p>;',
    `${keep(0, ['a'], 'x', 'x = [a];')} return <p>{x}{b}</p>;`, 'a useMemo the proof cannot unfold'],
  ['{ a, b }', 'const x = useMemo(async () => [a], [a]); return <p>{x}{b}</p>;',
    `${keep(0, ['a'], 'x', 'x = [a];')} return <p>{x}{b}</p>;`, 'a useMemo the proof cannot unfold'],
  ['{ a, b }', 'const x = useMemo(() => [a]); return <p>{x}{b}</p>;',
    `${keep(0, ['a'], 'x', 'x = [a];')} return <p>{x}{b}</p>;`, 'a useMemo the proof cannot unfold'],
  ['{ a, b }', 'const x = useCallback((q) => q + a, [a]); return <p on={x}>{b}</p>;',
    `${keep(0, ['a'], 'x', 'x = (q) => q + a;')} return <p on={x}>{b}</p>;`, YES],
  ['{ a, b }', 'const x = useCallback((q) => q + a, [b]); return <p on={x}>{b}</p>;',
    `${keep(0, ['a'], 'x', 'x = (q) => q + a;')} return <p on={x}>{b}</p>;`, "the author's useMemo leaves out a"],
  ['{ a, b }', 'const x = useCallback((q) => q + a, [a]); return <p on={x}>{b}</p>;',
    'const x = useCallback((q) => q + a, [a]); return <p on={x}>{b}</p>;', YES],
];

const SHAPE: readonly Rule[] = [
  // A guard keeps its books: each slot that is tested is stored, and each value that is stored is restored.
  ['{ a }', 'const x = [a]; return <p>{x}</p>;',
    `let x; if ($[0] !== a && $[1] !== a) { x = [a]; $[0] = a; $[2] = x; } else { x = $[2]; } ${PAGE}`,
    'a memo guard joins its tests with something other than ||'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;',
    `let x; if ($[0] !== a || a) { x = [a]; $[0] = a; $[1] = x; } else { x = $[1]; } ${PAGE}`,
    'a memo guard mixes slot tests with something else'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;',
    `let x; if ($[0] === a) { x = [a]; $[0] = a; $[1] = x; } else { x = $[1]; } ${PAGE}`, 'a memo guard has a test that is not `$[i] !== value`'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;',
    `let x; if ($[0] !== a) { x = [a]; $[0] = a; $[0] = a; $[1] = x; } else { x = $[1]; } ${PAGE}`, 'a memo slot is stored twice'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;',
    `let x; if ($[0] !== a) { x = [a]; $[1] = x; } else { x = $[1]; } ${PAGE}`, 'a memo guard tests one value and stores another'],
  ['{ a, b }', 'const x = [a]; return <p>{x}</p>;',
    `let x; if ($[0] !== a) { x = [a]; $[0] = b; $[1] = x; } else { x = $[1]; } ${PAGE}`, 'a memo guard tests one value and stores another'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;',
    `let x; if ($[0] !== a) { x = [a]; $[0] = a; $[1] = x; } else { x = $[0]; } ${PAGE}`, 'a memo guard restores the wrong slot'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;',
    `let x; if ($[0] !== a) { x = [a]; $[0] = a; $[1] = x; } ${PAGE}`, 'a memo guard does not restore what it stored'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;',
    `let x; if ($[0] !== a) { x = [a]; $[0] = a; $[1] = x; } else { x += $[1]; } ${PAGE}`, 'a memo guard restores the wrong slot'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;',
    `let x; if ($[a] !== a) { x = [a]; $[0] = a; $[1] = x; } else { x = $[1]; } ${PAGE}`, 'a memo slot is not a plain number'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;',
    `let x; if ($[0] !== a[0]) { x = [a]; $[0] = a; $[1] = x; } else { x = $[1]; } ${PAGE}`, 'a memo guard watches a computed or optional path'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;',
    `let x; if ($[0] !== a?.b) { x = [a]; $[0] = a; $[1] = x; } else { x = $[1]; } ${PAGE}`,
    'a memo guard watches something that is not a name or a path'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;',
    `let x; if ($[0] !== a[0].b) { x = [a]; $[0] = a; $[1] = x; } else { x = $[1]; } ${PAGE}`,
    'a memo guard watches something that is not a name or a path'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;',
    `let x; if ($[0] !== f(a)) { x = [a]; $[0] = a; $[1] = x; } else { x = $[1]; } ${PAGE}`,
    'a memo guard watches something that is not a name or a path'],
  ['{ a }', 'const x = [1]; return <p>{x}</p>;',
    `let x; if ($[0] === Symbol.for("react.memo_cache_sentinel")) { x = [1]; } else { x = $[0]; } ${PAGE}`,
    'a run-once memo guard never fills its slot'],
  ['{ a }', 'const x = [1]; return <p>{x}</p>;',
    `let x; if ($[0] === Symbol.for("other")) { x = [1]; $[0] = x; } else { x = $[0]; } ${PAGE}`,
    'a memo guard has a test that is not `$[i] !== value`'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;', `${keep(8, ['a'], 'x', 'x = [a];')} ${PAGE}`, 'a memo slot is outside the cache'],
  ['{ a }', 'const x = [a]; const y = [a]; return <p>{x}{y}</p>;',
    `${keep(0, ['a'], 'x', 'x = [a];')} ${keep(1, ['a'], 'y', 'y = [a];')} return <p>{x}{y}</p>;`, 'two memo guards share a slot'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;',
    `let y; if ($[0] !== a) { ${keep(2, ['a'], 'x', 'x = [a];')} y = x; $[0] = a; $[1] = y; } else { y = $[1]; } return <p>{y}</p>;`,
    'one memo guard sits inside another'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;',
    `const x = [a]; if ($[0] !== a) { $[0] = a; $[1] = x; } else { x = $[1]; } ${PAGE}`, 'a memo guard restores x, which already had a value'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;',
    `let x; if ($[0] !== a) { $[0] = a; $[1] = x; } else { x = $[1]; } ${PAGE}`, 'a memo guard restores x, which it does not always set'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;', `let x; let y; x = [a]; ${PAGE}`, 'y never gets a value'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;', `const x = [a]; { const x = 1; } ${PAGE}`, 'ReturnStatement became BlockStatement'],
  ['{ a }', 'const x = [a]; return <p>{x}</p>;', `const a = 1; const x = [a]; ${PAGE}`, 'the name a is declared twice'],
  // The same steps, in the same order, each once.
  ['{ a }', 'f(a); g(a); return <p />;', 'f(a); g(a); return <p />;', YES],
  ['{ a }', 'f(a); g(a); return <p />;', 'g(a); f(a); return <p />;', 'name changed'],
  ['{ a }', 'f(a); g(a); return <p />;', 'f(a); return <p />;', 'ExpressionStatement became ReturnStatement'],
  ['{ a }', 'f(a); return <p />;', 'f(a); return <p />; g(a);', 'the output adds a ExpressionStatement'],
  ['{ a }', 'f(a); return <p />;', 'const y = 1; f(a); return <p />;', 'the output adds the name y'],
  ['{ a }', 'f(a); return <p />;', 'const t0 = g(a); f(a); return <p />;', 'the output works out a value the source does not'],
  ['{ a }', 'f(a); return <p />;', 'const t0 = -a; f(a); return <p />;', 'the output works out a value the source does not'],
  ['{ a }', 'f(a); return <p />;', 'const t0 = [a, () => g()]; f(a); return <p />;', YES],
  ['{ a }', 'const x = f(a); g(a); return <p>{x}</p>;', 'const t0 = f(a); g(a); const x = t0; return <p>{x}</p>;', YES],
  ['{ a }', 'g(a); const x = f(a); return <p>{x}</p>;', 'const t0 = f(a); g(a); const x = t0; return <p>{x}</p>;', 'the output does things in another order'],
  ['{ a }', 'g(a); const x = a.b; return <p>{x}</p>;', 'const t0 = a.b; g(a); const x = t0; return <p>{x}</p>;', 'the output does things in another order'],
  ['{ a }', 'const x = a.b; g(a); return <p>{x}</p>;', 'g(a); const x = a.b; return <p>{x}</p>;', 'the output does things in another order'],
  ['{ a }', 'const x = f(a); return <p>{x}{x}</p>;', 'const t0 = f(a); return <p>{t0}{t0}</p>;', 'the output drops the name x'],
  ['{ a }', 'return <p>{f(a)}{f(a)}</p>;', 'const t0 = f(a); return <p>{t0}{t0}</p>;', 't0 is used twice'],
  ['{ a }', 'return <p>{a && f(a)}</p>;', 'const t0 = f(a); return <p>{a && t0}</p>;', 'the output does work early that the source does only sometimes'],
  ['{ a }', 'return <p>{a && [a]}</p>;', 'const t0 = [a]; return <p>{a && t0}</p>;', YES],
  ['{ a }', 'return <p on={() => f(a)} />;', 'const t0 = f(a); return <p on={() => t0} />;', 'a value made inside a function was moved out of it'],
  ['{ a }', 'return <p>{t1}</p>;', 'return <p>{t1}</p>;', 'the source uses the name t1, which the compiler keeps for itself'],
  ['{ a }', 'const t1 = a; return <p>{t1}</p>;', 'const t1 = a; return <p>{t1}</p>;', 'the source uses the name t1, which the compiler keeps for itself'],
  ['{ a }', 'const _c1 = a; return <p>{t9}</p>;', 'const _c1 = a; return <p>{t9}</p>;', 'the source uses the name t9, which the compiler keeps for itself'],
  ['{ a }', 'return <p>{a}</p>;', 'return <p>{t5}</p>;', 'the output uses t5, which it never made'],
  // Branches.
  ['{ a }', 'if (a) return <i />; else f(a); return <p />;', 'if (a) { return <i />; } else { f(a); } return <p />;', YES],
  ['{ a }', 'if (a) return <i />; else f(a); return <p />;', 'if (a) { return <i />; } return <p />;', 'the output drops an else'],
  ['{ a }', 'if (a) return <i />; return <p />;', 'if (a) { return <i />; } else { f(a); } return <p />;', 'the output adds a ExpressionStatement'],
  ['{ a }', 'if (a) return <i />; return <p />;', 'if (!a) { return <i />; } return <p />;', 'Identifier became UnaryExpression'],
  ['{ a }', 'if (a) return <i />; return <p />;', 'f(a); return <p />;', 'the output drops an if'],
  ['{ a }', 'if (a) { const x = [a]; return <i>{x}</i>; } return <p />;',
    `if (a) { ${keep(0, ['a'], 'x', 'x = [a];')} return <i>{x}</i>; } return <p />;`, YES],
  ['{ a }', 'if (a) { const x = [a]; return <i>{x}</i>; } return <p />;',
    `${keep(0, ['a'], 'x', 'x = [a];')} if (a) { return <i>{x}</i>; } return <p />;`, 'the output drops the name x'],
  ['{ a }', 'return a ? <i /> : <b />;', 'return a ? <b /> : <i />;', 'name changed'],
  ['{ a }', 'return <p>{a || 1}</p>;', 'return <p>{a ?? 1}</p>;', 'an operator changed'],
  ['{ a }', 'for (const x of a) f(x); return <p />;', 'for (const x of a) f(x); return <p />;', YES],
  ['{ a }', 'let i = 0; while (i < a) i += 1; return <p>{i}</p>;', 'let i = 0; while (i < a) i += 1; return <p>{i}</p>;', YES],
  // Names and declarations.
  ['{ a }', 'let x; if (a) x = 1; return <p>{x}</p>;', 'let x = undefined; if (a) { x = 1; } return <p>{x}</p>;', YES],
  ['{ a }', 'let x; if (a) x = 1; return <p>{x}</p>;', 'let x = 2; if (a) { x = 1; } return <p>{x}</p>;', 'x starts with a value the source does not give it'],
  ['{ a }', 'let x = 0; if (a) x = 1; return <p>{x}</p>;', 'const x = 0; if (a) { x = 1; } return <p>{x}</p>;', 'x is written to but was made a const'],
  ['{ a }', 'const x = a; return <p>{x}</p>;', 'return <p>{a}</p>;', 'the output drops the name x'],
  ['{ a }', 'function x() { return a; } return <p on={x} />;', 'const x = function x() { return a; }; return <p on={x} />;', YES],
  ['{ a }', 'function x() { return a; } return <p on={x} />;', 'const x = function x() { return 1; }; return <p on={x} />;', 'Identifier became Literal'],
  // Patterns.
  ['p', 'const { a, b } = p; return <p>{a}{b}</p>;', 'const { a, b } = p; return <p>{a}{b}</p>;', YES],
  ['p', 'const { a, b } = p; return <p>{a}{b}</p>;', 'const a = p.a; const b = p.b; return <p>{a}{b}</p>;', YES],
  ['p', 'const { a, b } = p; return <p>{a}{b}</p>;', 'const a = p.b; const b = p.a; return <p>{a}{b}</p>;', 'a is read from the wrong place'],
  ['p', 'const { a, b } = p; return <p>{a}{b}</p>;', 'const a = p.a; const b = q.b; return <p>{a}{b}</p>;', 'b is read from another value'],
  ['p', 'const { a, b } = p; return <p>{a}{b}</p>;', 'const a = p.a; return <p>{a}{b}</p>;', 'the output drops the name b'],
  ['p', 'const { a, b } = p; return <p>{a}{b}</p>;', 'const a = p?.a; const b = p.b; return <p>{a}{b}</p>;', 'a is not read the way the source reads it'],
  ['p', 'const { a, b } = p; return <p>{a}{b}</p>;', 'const a = p; const b = p.b; return <p>{a}{b}</p>;', 'a is not read the way the source reads it'],
  ['p', 'const { a, ...b } = p; return <p>{a}{b}</p>;', 'const a = p.a; const b = p.b; return <p>{a}{b}</p>;', 'a pattern the proof cannot unfold'],
  ['p', 'const { [k]: a } = p; return <p>{a}</p>;', 'const a = p.k; return <p>{a}</p>;', 'a pattern the proof cannot unfold'],
  ['p', 'const { a, b } = f(p); return <p>{a}{b}</p>;', 'const t0 = f(p); const a = t0.a; const b = t0.b; return <p>{a}{b}</p>;', YES],
  ['p', 'const { a } = f(p); return <p>{a}</p>;', 'const a = f(p).a; return <p>{a}</p>;', 'a pattern works its value out more than once'],
  ['p', 'const [, a] = useState(p); return <p>{a}</p>;', 'const t0 = useState(p); const a = t0[1]; return <p>{a}</p>;', YES],
  ['p', 'const [, a] = useState(p); return <p>{a}</p>;', 'const t0 = useState(p); const a = t0[0]; return <p>{a}</p>;', 'a is read from the wrong place'],
  ['p', 'const { a = 1 } = p; return <p>{a}</p>;', 'let a = p.a; if (a === undefined) { a = 1; } return <p>{a}</p>;', YES],
  ['p', 'const { a = 1 } = p; return <p>{a}</p>;', 'let a = p.a; if (a === undefined) { a = 2; } return <p>{a}</p>;', 'value changed'],
  ['p', 'const { a = 1 } = p; return <p>{a}</p>;', 'let a = p.a; if (a !== undefined) { a = 1; } return <p>{a}</p>;', 'a default the proof cannot unfold'],
  ['p', 'const { a = 1 } = p; return <p>{a}</p>;', 'let a = p.a; if (p === undefined) { a = 1; } return <p>{a}</p>;', 'a default the proof cannot unfold'],
  ['p', 'const { a = 1 } = p; return <p>{a}</p>;', 'let a = p.a; if (a === null) { a = 1; } return <p>{a}</p>;', 'a default the proof cannot unfold'],
  ['p', 'const { a = 1 } = p; return <p>{a}</p>;', 'let a = p.a; if (a === undefined) { a += 1; } return <p>{a}</p>;', 'a default the proof cannot unfold'],
  ['p', 'const { a = 1 } = p; return <p>{a}</p>;', 'let a = p.a; if (a === undefined) { p = 1; } return <p>{a}</p>;', 'a default the proof cannot unfold'],
  ['p', 'const { a = 1 } = p; return <p>{a}</p>;', 'let a = p.a; if (a === undefined) { a = 1; f(); } return <p>{a}</p>;', 'a default the proof cannot unfold'],
  ['p', 'const { a = 1 } = p; return <p>{a}</p>;',
    'let a = p.a; if (a === undefined) { a = 1; } else { f(); } return <p>{a}</p>;', 'a default the proof cannot unfold'],
  // Expressions and JSX.
  ['{ a }', 'return <p>{a!}{(a as string)}</p>;', 'return <p>{a}{a}</p>;', YES],
  ['{ a }', 'return <p a="b">x  y{" "}</p>;', 'return <p a={"b"}>x  y{" "}</p>;', YES],
  ['{ a }', 'return <p>x</p>;', 'return <p>y</p>;', 'the text between two tags changed'],
  ['{ a }', 'return <p a="b" />;', 'return <p b="b" />;', 'name changed'],
  ['{ a }', 'return <p a="b" />;', 'return <p a="c" />;', 'value changed'],
  ['{ a }', 'return <p a />;', 'return <p a={true} />;', 'value changed'],
  ['{ a }', 'return <p {...a} />;', 'return <p {...a} />;', YES],
  ['{ a }', 'return <><i />{/* no */}<b /></>;', 'return <><i /><b /></>;', YES],
  ['{ a }', 'return <><i /><b /></>;', 'return <><i /></>;', 'JSX children went from 2 to 1'],
  ['{ a }', 'return <p>{<i />}</p>;', 'return <p><i /></p>;', 'JSXExpressionContainer became JSXElement'],
  ['{ a }', 'return <p><i /></p>;', 'return <p>{<i />}</p>;', YES],
  ['{ a }', 'f(a.b(1)); return <p />;', 'f(a.b(2)); return <p />;', 'value changed'],
  ['{ a }', 'f(a?.b); return <p />;', 'f(a.b); return <p />;', 'ChainExpression became MemberExpression'],
  ['{ a }', 'f?.(a); return <p />;', 'f(a); return <p />;', 'ChainExpression became CallExpression'],
  ['{ a }', 'f({ a, b: 1 }); return <p />;', 'f({ a: a, b: 1 }); return <p />;', YES],
  ['{ a }', 'f({ a, [a]: 1 }); return <p />;', 'f({ a, a: 1 }); return <p />;', 'computed changed'],
  ['{ a }', 'f([a, , 1]); return <p />;', 'f([a, 1]); return <p />;', 'elements went from 3 to 2'],
  ['{ a }', 'f(1); return <p />;', 'f("1"); return <p />;', 'value changed'],
  ['{ a }', 'f(!a); return <p />;', 'f(-a); return <p />;', 'operator changed'],
  ['{ a }', 'f(async () => a); return <p />;', 'f(() => a); return <p />;', 'async changed'],
];

test('a step may be skipped only when that changes nothing', () => {
  assert.deepEqual(answers(SAFE), SAFE);
});

test("only React's own hooks give back the same thing every time, whatever name they came in under", () => {
  const made = (hook: string): string =>
    `function A({ a }) { const $ = _c(9); const x = ${hook}(a); ${keep(0, [], 'y', 'y = () => { x.current = 1; };')} return <p on={y} />; }`;
  const source = (hook: string): string => `function A({ a }) { const x = ${hook}(a); const y = () => { x.current = 1; }; return <p on={y} />; }`;
  const asked = (hook: string, imports: string): string => judged(source(hook), made(hook), imports);
  assert.equal(asked('React.useRef', "import * as React from 'react';\n"), YES);
  assert.equal(asked('React.useRef', "import React from 'react';\n"), YES);
  const unwatched = 'a memo guard reads x.current but does not watch it';
  assert.equal(asked('Other.useRef', "import { useRef } from 'react';\nimport * as Other from 'other';\n"), unwatched);
  assert.equal(asked('useRef', "import { useRef } from 'other';\n"), unwatched);
});

test('what is left without the guards is the source, piece by piece', () => {
  assert.deepEqual(answers(SHAPE), SHAPE);
});
