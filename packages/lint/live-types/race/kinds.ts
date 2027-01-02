// How a random edit changes a text: the ways people do, by kind.
/** The dice of one race: the same seed throws the same numbers. */
export interface Dice { readonly rnd: () => number; readonly pick: <T>(all: readonly T[]) => T | undefined; readonly big: () => string }
export function dice(seed: number): Dice {
  let state = Math.imul(seed, 2654435761) >>> 0;
  const rnd = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(all: readonly T[]): T | undefined => all[Math.floor(rnd() * all.length)];
  const big = (): string => String(Math.floor(rnd() * 1e6));
  return { rnd, pick, big };
}

const BODY = /\)(?:: [\w<>[\] |.]+)? (?:=> )?\{\n/g, DECLARED = /export (const|function|class|interface|type) (\w+)/g;

/** The ways to change a text. What finds nothing to change gives the text back. */
export function kindsOf({ rnd, pick, big }: Dice): Readonly<Record<string, (text: string) => string>> {
  /** Changes one random match, or nothing when there is none. */
  function change(text: string, find: RegExp, to: (m: RegExpExecArray) => string): string {
    const m = pick([...text.matchAll(find)]);
    return m ? text.slice(0, m.index) + to(m) + text.slice(m.index + m[0].length) : text;
  }
  return {
    comment: (t) => change(t, /\n\n/g, () => `\n// live ${big()}\n\n`),
    'body: statement added': (t) => change(t, BODY, (m) => `${m[0]}  void ${big()};\n`),
    'body: value changed': (t) => change(t, /\b\d+\b(?=[;,)])/g, () => String(Math.floor(rnd() * 90) + 10)),
    'body: wrong assignment': (t) => change(t, BODY, (m) => `${m[0]}  const live: number = 'a'; void live;\n`),
    'export added': (t) => `${t}\nexport const live${big()} = { a: 1, b: 'x' };\n`,
    'export renamed': (t) => change(t, DECLARED, (m) => `${m[0]}Live`),
    'export taken away': (t) => change(t, DECLARED, (m) => m[0].slice('export '.length)),
    'signature: annotated type changed': (t) =>
      change(t, /\): (string|number|boolean)\b/g, () => `): ${pick(['string', 'number', 'boolean', 'bigint']) ?? ''}`),
    'signature: parameter added': (t) => change(t, /export function \w+\(/g, (m) => `${m[0]}live: number, `),
    'type: optional member added': (t) => change(t, /export interface \w+[^{\n]*\{/g, (m) => `${m[0]} readonly liveMember?: number;`),
    'type: needed member added': (t) => change(t, /export interface \w+[^{\n]*\{/g, (m) => `${m[0]} readonly liveMember: number;`),
    'type: member type changed': (t) =>
      change(t, /(\w+\??): (string|number|boolean)(?=[;,\n ])/g, (m) => `${m[1] ?? ''}: ${pick(['string', 'number', 'boolean', 'Date']) ?? ''}`),
    'type: member removed': (t) => change(t, /\n {2}(?:readonly )?\w+\??: [^\n{}()]+;(?=\n)/g, () => ''),
    'type: literal changed': (t) => change(t, /\| '([\w-]+)'/g, (m) => `| '${m[1] ?? ''}_x'`),
    'inferred: return changed': (t) => change(t, /=> ([\w.]+)(?=[;,)\n])/g, (m) => `=> String(${m[1] ?? ''})`),
    'inferred: value changed': (t) => change(t, /\n(?:export )?const \w+ = (?=[^\n]*;\n)/g, (m) => `${m[0]}1 as unknown as Date ?? `),
    'import: name dropped': (t) => change(t, /import (?:type )?\{ (\w+), /g, (m) => m[0].replace(`${m[1] ?? ''}, `, '')),
    'import: wrong path': (t) => change(t, /from '(\.[^']+)\.ts'/g, (m) => `from '${m[1] ?? ''}-live.ts'`),
    'import: added': (t) =>
      (t.includes("from 'node:os'") ? t : `import { cpus as liveCpus } from 'node:os';\n${t}\nexport const liveCount: number = liveCpus().length;\n`),
    'syntax error': (t) => (rnd() < 0.3 ? change(t, /\);\n/g, () => ';\n') : t),
  };
}
