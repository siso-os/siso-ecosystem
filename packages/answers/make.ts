// make: a value for each shape, made only from a list of choices. The same list gives the same value again, so an input
// can be replayed, given fresh to each version, and made smaller by making its list smaller. Choice 0 is the plainest.
import type { Shape } from './shape.ts';

export type Pick = (n: number) => number;
export interface Words {
  readonly numbers: readonly number[];
  readonly strings: readonly string[];
  readonly regexes: readonly string[];
  readonly names: readonly string[];
  /** Whole lists of texts or numbers that stand in the code. */ readonly lists: readonly (readonly (string | number)[])[];
}
/** What one input is made with. `level` 0 is the wide, random kind; 1 and up take the first few plain values only. */
export interface Making {
  pick: Pick;
  level: number;
  odd: boolean;
  depth: number;
  nums: number[];
  strs: string[];
  /** What the running code compared with: only ever grows, so a choice keeps its meaning. */ readonly heard: Heard;
}
export interface Heard {
  readonly nums: number[];
  readonly strs: string[];
}

const EDGES = [
  -1,
  0.5,
  100,
  1000,
  2 ** 31 - 1,
  2 ** 31,
  -(2 ** 31),
  2 ** 32,
  2 ** 53 - 1,
  2 ** 53,
  -(2 ** 53),
  0.1,
  1e-7,
  1e21,
  Number.MAX_VALUE,
  Number.MIN_VALUE,
  Number.EPSILON,
];
export const TAME = 1000;
const ODD = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0];
const COMMON = [
  '',
  'a',
  'b',
  'A',
  '0',
  '1',
  ' ',
  'ab',
  'a b',
  '-1',
  '1.5',
  'a,b',
  'a/b',
  '/',
  '.',
  '..',
  '-',
  '_',
  ':',
  '\n',
  'a\nb',
  '"',
  "'",
  'é',
  'ß',
  '😀',
  '\ud800',
  '\0',
  '__proto__',
  'null',
  'true',
  '2026-01-31',
  '2026-02-29',
  '2024-02-29',
  '2026-12-31T23:59:59.999Z',
  '2026-03-29T01:30:00+01:00',
  '2026-13-01',
  '12:30',
  '01/02/2026',
  '1e3',
  '0x10',
  ' a ',
  'a@b',
  'https://a.b/c?d=e#f',
  '127.0.0.1',
  '1,000',
  '00',
  '+1',
  'Ａ',
];
const LETTERS = [
  'a',
  'b',
  'A',
  'Z',
  '0',
  '1',
  '9',
  ' ',
  '-',
  '_',
  '.',
  '/',
  ':',
  ',',
  '\n',
  '\t',
  '"',
  "'",
  '\\',
  '$',
  '{',
  '}',
  '(',
  ')',
  '[',
  ']',
  '<',
  '>',
  '&',
  '=',
  '+',
  '*',
  '?',
  '|',
  '#',
  '@',
  '%',
  '~',
  '`',
  'é',
  '\u200b',
  '\u00a0',
  '😀',
  'İ',
  'ſ',
];

/** A text that a regular expression is likely to match, and then sometimes one letter beside it. */
function likeRegex(source: string, pick: Pick, word: () => string = () => ''): string {
  const body = source.replace(/^\/([\s\S]*)\/[a-z]*$/, '$1');
  let i = 0;
  const cls = (): string => {
    // after '['
    let not = false;
    const set: string[] = [];
    if (body[i] === '^') {
      not = true;
      i++;
    }
    while (i < body.length && body[i] !== ']') {
      if (body[i] === '\\') {
        i++;
        set.push(escape());
        continue;
      }
      const from = body[i++] ?? '';
      if (body[i] === '-' && body[i + 1] !== ']' && i + 1 < body.length) {
        i++;
        const to = body[i++] ?? from;
        const a = from.charCodeAt(0),
          b = to.charCodeAt(0);
        set.push(String.fromCharCode(a + pick(Math.max(1, b - a + 1))));
      } else set.push(from);
    }
    i++;
    if (not) {
      for (const c of ['a', '0', ' ', '-', '.', '\n', 'Z']) if (!set.includes(c)) return c;
      return 'q';
    }
    return set.length ? (set[pick(set.length)] ?? '') : '';
  };
  const escape = (): string => {
    // after a backslash
    const c = body[i++] ?? '';
    if (c === 'd') return String(pick(10));
    if (c === 'w') return 'a0_Zb'[pick(5)] ?? 'a';
    if (c === 's') return ' \n\t'[pick(3)] ?? ' ';
    if (c === 'S' || c === 'D') return 'ax-.'[pick(4)] ?? 'a';
    if (c === 'W') return ' -./'[pick(4)] ?? ' ';
    if (c === 'n') return '\n';
    if (c === 't') return '\t';
    if (c === 'r') return '\r';
    if (c === '0') return '\0';
    if (c === 'b' || c === 'B') return '';
    if (c === 'p' || c === 'P') {
      const e = body.indexOf('}', i);
      if (e >= 0) i = e + 1;
      return c === 'p' ? 'é' : ' ';
    }
    if (c === 'u' && body[i] === '{') {
      const e = body.indexOf('}', i),
        v = Number.parseInt(body.slice(i + 1, e), 16);
      i = e + 1;
      return Number.isNaN(v) || v > 0x10ffff ? '' : String.fromCodePoint(v);
    }
    if (c === 'u' || c === 'x') {
      const w = c === 'u' ? 4 : 2,
        v = Number.parseInt(body.slice(i, i + w), 16);
      i += w;
      return Number.isNaN(v) ? c : String.fromCharCode(v);
    }
    if (c === 'k') {
      const e = body.indexOf('>', i);
      if (e >= 0) i = e + 1;
      return '';
    }
    return /[1-9]/.test(c) ? '' : c;
  };
  const alternatives = (depth: number): string => {
    const all: string[] = [''];
    while (i < body.length && body[i] !== ')') {
      if (body[i] === '|') {
        i++;
        all.push('');
        continue;
      }
      const start = i;
      const c = body[i++] ?? '';
      let atom = '';
      if (c === '(') {
        let dead = false;
        if (body[i] === '?') {
          const m = /^\?(?:<([=!])|<[^>]*>|([=!:])|[a-z-]*:)/.exec(body.slice(i));
          if (m) {
            i += m[0].length;
            dead = m[1] !== undefined || m[2] === '=' || m[2] === '!';
          }
        }
        const inner = depth > 20 ? '' : alternatives(depth + 1);
        i++;
        atom = dead ? '' : inner;
      } else if (c === '[') atom = cls();
      else if (c === '\\') atom = escape();
      else if (c === '.') atom = 'a-0 '[pick(4)] ?? 'a';
      else if (c !== '^' && c !== '$') atom = c;
      const q = /^(?:[*+?]|\{(\d+)(,(\d*))?\})\??/.exec(body.slice(i));
      if (q) {
        const after = i + q[0].length;
        const lo = q[0][0] === '+' ? 1 : q[1] ? Number(q[1]) : 0;
        const hi = q[0][0] === '?' ? 1 : q[1] ? (q[2] ? (q[3] ? Number(q[3]) : lo + 2) : lo) : lo + 2;
        // What may be anything is often the place where another word of the code is looked for.
        const any = body[start] === '.' && q[0][0] !== '?' && pick(2) === 1;
        const n = any ? 1 : lo + pick(Math.max(1, Math.min(hi, lo + 40) - lo + 1));
        let made = '';
        if (any) atom = word();
        for (let r = 0; r < Math.min(n, 300); r++) {
          if (r === 0) {
            made = atom;
            continue;
          }
          if (body[start] === '(' && n > 20) {
            made += atom;
            continue;
          }
          i = start;
          const d = body[i++];
          if (d === '[') made += cls();
          else if (d === '\\') made += escape();
          else made += atom;
        }
        atom = n === 0 ? '' : made;
        i = after;
      }
      all[all.length - 1] += atom;
    }
    return all[pick(all.length)] ?? '';
  };
  const s = alternatives(0);
  return s.slice(0, 2000);
}

/** Where the code asks for letters by number, its numbers and their neighbours are letters too. */
const asLetters = (w: Words): string[] =>
  w.names.some((n) => n === 'charCodeAt' || n === 'codePointAt')
    ? w.numbers
        .flatMap((n) => [n, n + 1, n - 1])
        .filter((n) => Number.isInteger(n) && n >= 0 && n <= 0x10ffff)
        .map((n) => String.fromCodePoint(n))
    : [];

/** `tame` keeps every number small: some rules count to the number they are given. */
export function maker(shape: Shape, words: Words, tame = false): (m: Making) => unknown {
  const nums = [...new Set(words.numbers)].slice(0, 200),
    strs = [...new Set([...words.strings, ...asLetters(words)])].slice(0, 400),
    regs = words.regexes,
    names = words.names.slice(0, 40);
  const plainNums = [...new Set([0, 1, 2, ...nums.slice(0, 6).flatMap((n) => [n, n + 1, n - 1]), -1, 3, 0.5, 100])];
  const plainStrs = [...new Set(['', 'a', ...strs.slice(0, 10), 'b', ' ', '1'])];
  const num = (m: Making): number => {
    const { pick } = m;
    let v: number;
    if (m.level) v = plainNums[pick(Math.min(plainNums.length, m.level * 3))] ?? 0;
    else
      switch (pick(14)) {
        case 0:
          v = pick(10);
          break;
        case 12:
        case 13:
          v = (m.heard.nums[pick(m.heard.nums.length || 1)] ?? 1) + ([0, 1, -1][pick(3)] ?? 0);
          break;
        case 1:
          v = nums.length ? (nums[pick(nums.length)] ?? 0) + ([0, 1, -1][pick(3)] ?? 0) : pick(100);
          break;
        case 2:
        case 3:
          v = m.nums.length ? (m.nums[pick(m.nums.length)] ?? 0) + ([0, 1, -1][pick(3)] ?? 0) : pick(100);
          break;
        case 4:
        case 5:
          v = pick(10 ** (1 + pick(9)));
          break;
        case 6:
          v = EDGES[pick(EDGES.length)] ?? 0;
          break;
        case 7:
          v = pick(10_000) / ([10, 100, 4, 3][pick(4)] ?? 10);
          break;
        case 8:
          v = -pick(10 ** (1 + pick(6)));
          break;
        case 9:
          v = nums.length ? (nums[pick(nums.length)] ?? 0) * ([1, 2, 0.5, 3, -1, 10][pick(6)] ?? 1) + (nums[pick(nums.length)] ?? 0) * pick(2) : pick(1000);
          break;
        case 10:
          v = 1_600_000_000_000 + pick(2 ** 31 - 1) * 256;
          break; // a moment, in ms
        default:
          if (pick(3) === 0) {
            v = ODD[pick(ODD.length)] ?? 0;
          } else {
            const hi = pick(2 ** 31 - 1) * (pick(2) ? 1 : -1);
            v = hi * 2 ** (pick(60) - 30) + pick(1000) / 1000;
          }
      }
    if (tame && !(Math.abs(v) <= TAME)) v = Number.isFinite(v) ? Math.trunc(v % TAME) : 0;
    if (!Number.isFinite(v) || Object.is(v, -0)) m.odd = true;
    m.nums.push(v);
    return v;
  };
  const piece = (m: Making): string => {
    const { pick } = m;
    switch (pick(6)) {
      case 5:
        return m.heard.strs[pick(m.heard.strs.length || 1)] ?? '';
      case 0:
        return COMMON[pick(COMMON.length)] ?? '';
      case 1:
        return strs[pick(strs.length || 1)] ?? 'a';
      case 2:
        return LETTERS[pick(LETTERS.length)] ?? 'a';
      case 3:
        return String(pick(10 ** (1 + pick(5))));
      default:
        return regs.length
          ? likeRegex(regs[pick(regs.length)] ?? '', pick, () => {
              const at = pick(strs.length + regs.length + 1);
              return strs[at] ?? likeRegex(regs[at - strs.length] ?? '', pick);
            })
          : (m.strs[pick(m.strs.length || 1)] ?? 'a');
    }
  };
  const str = (m: Making): string => {
    const { pick } = m;
    let s = '';
    if (m.level) s = plainStrs[pick(Math.min(plainStrs.length, m.level * 3))] ?? '';
    else
      switch (pick(10)) {
        case 8:
        case 9:
          s = m.heard.strs[pick(m.heard.strs.length || 1)] ?? 'b';
          break;
        case 0:
          s = COMMON[pick(COMMON.length)] ?? '';
          break;
        case 1:
          s = strs[pick(strs.length || 1)] ?? 'x';
          break;
        case 2:
        case 3:
          s = m.strs[pick(m.strs.length || 1)] ?? 'a';
          break;
        case 4:
          s = piece(m);
          break;
        case 5: {
          const n = pick(8);
          for (let i = 0; i < n; i++) s += LETTERS[pick(LETTERS.length)] ?? '';
          break;
        }
        case 6: {
          const n = 2 + pick(4);
          for (let i = 0; i < n; i++) s += piece(m);
          break;
        }
        default: {
          // one letter beside a text that means something
          const base = Array.from(pick(2) ? piece(m) : (m.strs[pick(m.strs.length || 1)] ?? piece(m))),
            at = pick(base.length + 1);
          const how = pick(4),
            c = LETTERS[pick(LETTERS.length)] ?? 'a';
          if (how === 0) base.splice(at, 1);
          else if (how === 1) base.splice(at, 0, c);
          else if (how === 2) base.splice(at, 1, c);
          s = how === 3 ? (pick(2) ? base.join('').toUpperCase() : base.join('').toLowerCase()) : base.join('');
        }
      }
    m.strs.push(s);
    return s;
  };
  const json = (m: Making): unknown => {
    const kind = m.pick(m.level ? Math.min(8, 2 + m.level * 2) : m.depth > 4 ? 5 : 9);
    switch (kind) {
      case 0:
        return null;
      case 1:
        return str(m);
      case 2:
        return num(m);
      case 3:
        return m.pick(2) === 1;
      case 4:
        return undefined;
      case 5:
        return list(m, json);
      default: {
        const o: Record<string, unknown> = {};
        for (const n of names) if (m.pick(names.length > 6 ? 3 : 2) === 0) put(o, n, deeper(m, json));
        return o;
      }
    }
  };
  const put = (o: Record<string, unknown>, k: string, v: unknown): void => {
    if (k === '__proto__') Object.defineProperty(o, k, { value: v, enumerable: true, configurable: true, writable: true });
    else o[k] = v;
  };
  const deeper = <T>(m: Making, f: (m: Making) => T): T => {
    m.depth++;
    const v = f(m);
    m.depth--;
    return v;
  };
  const list = <T>(m: Making, f: (m: Making) => T): T[] => {
    const n = m.depth > 5 ? 0 : m.level ? m.pick(Math.min(4, 1 + m.level)) : m.pick(8) === 7 ? m.pick(24) : m.pick(5),
      out: T[] = [];
    for (let i = 0; i < n; i++) {
      const v = deeper(m, f);
      // Things in a list often belong together: sometimes an item is one before it with a single field of its own.
      const like = m.level || i === 0 || m.pick(4) !== 0 ? undefined : out[m.pick(i)];
      if (like && v && Object.getPrototypeOf(like) === Object.prototype && Object.getPrototypeOf(v) === Object.prototype) {
        const keys = Object.keys(v),
          k = keys[m.pick(keys.length || 1)];
        out.push((k === undefined || k === '__proto__' ? { ...like } : { ...like, [k]: v[k as keyof typeof v] }));
      } else out.push(like !== undefined && typeof like !== 'object' ? like : v);
    }
    return out;
  };
  const known = new Map<Shape, (m: Making) => unknown>();
  const of = (s: Shape): ((m: Making) => unknown) => {
    const had = known.get(s);
    if (had) return had;
    let f: (m: Making) => unknown = () => undefined;
    known.set(s, (m) => f(m));
    switch (s.k) {
      case 'num':
        f = num;
        break;
      case 'str':
        f = str;
        break;
      case 'bool':
        f = (m) => m.pick(2) === 1;
        break;
      case 'big':
        f = (m) => {
          const v = num(m);
          return BigInt(Number.isFinite(v) ? Math.trunc(v) : 0);
        };
        break;
      case 'json':
        f = json;
        break;
      case 'date':
        f = (m) => new Date(num(m));
        break;
      case 'one':
        f = (m) => s.of[m.pick(s.of.length)];
        break;
      case 'arr': {
        const g = of(s.of),
          whole = words.lists.filter((l) => l.every((x) => typeof x === (s.of.k === 'str' ? 'string' : s.of.k === 'num' ? 'number' : '')));
        f = whole.length ? (m) => (!m.level && m.pick(4) === 3 ? [...(whole[m.pick(whole.length)] ?? [])] : list(m, g)) : (m) => list(m, g);
        break;
      }
      case 'set': {
        const g = of(s.of);
        f = (m) => new Set(list(m, g));
        break;
      }
      case 'tup': {
        const g = s.of.map(of);
        f = (m) => g.map((x) => deeper(m, x));
        break;
      }
      case 'dict': {
        const g = of(s.of);
        f = (m) => {
          const o: Record<string, unknown> = {};
          for (const k of list(m, str)) put(o, k, deeper(m, g));
          return o;
        };
        break;
      }
      case 'map': {
        const k = of(s.key),
          g = of(s.of);
        f = (m) => new Map(list(m, (x) => [k(x), g(x)] as const));
        break;
      }
      case 'text': {
        const g = s.of.map(of);
        f = (m) => s.parts.reduce((a, p, i) => a + p + (g[i] ? String(g[i]?.(m)) : ''), '');
        break;
      }
      case 'any1': {
        const g = s.of.map(of),
          leaf = Math.max(
            0,
            s.of.findIndex((x) => ['one', 'num', 'str', 'bool'].includes(x.k)),
          );
        f = (m) => (m.depth > 6 ? g[leaf] : g[m.pick(g.length)])?.(m);
        break;
      }
      case 'rec': {
        const g = s.of.map((x) => ({ name: x.name, maybe: x.maybe, make: of(x.shape) }));
        f = (m) => {
          const o: Record<string, unknown> = {};
          for (const x of g) if (!x.maybe || (m.depth <= 6 && m.pick(3) !== 0)) put(o, x.name, deeper(m, x.make));
          return o;
        };
        break;
      }
      default:
        break;
    }
    known.set(s, f);
    return f;
  };
  return of(shape);
}
