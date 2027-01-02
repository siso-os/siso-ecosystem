// lexJs against the TypeScript parser. Programs are seeded lists of small statements; only those TypeScript parses without a
// complaint count. Each check asks what lex.ts promises: every name stays readable, and the inside of a comment, string,
// template, regex or page text is blank. A failure is cut to the fewest statements that still fail.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';
import { SeededRng } from '../dst/index.ts';
import { ddminShrink } from '../deploy/shadow/equiv/index.ts';
import { blank, lexJs } from './lex.ts';

type Lex = (src: string, jsx: boolean) => { readonly code: string };
const SEEDS = [1, 2, 3], PROGRAMS = 150;
const STATEMENTS: readonly string[] = [
  'const a = b / c / d;', 'const r = /a[/]b/g.test(s);', 'x = y++ / two / z;', 'if (ok) /re\'/.test(s);', "const s = 'don\\'t';",
  "const t = `a ${ {k: '}'}.k } b ${ `n${one}` }`;", "// it's a comment", '/* "q */', 'function f() { return /* c */ /r"e/; }',
  "const u = 'http://x';", 'const w = (a + b) / 2 / three;', 'const z = x.y / 2 / foo.bar;', 'const k = typeof /x/;',
  'const q = ok ? /x/ : /y/;', 'const big = arr[0] / arr[1] / last;', 'const neg = !/x"/.test(s);', "const h = \"a\\\"b\" + 'c';",
  'const m = `line1\nline2 ${xx}`;', "if (a /* ( */) /'/.test(s);",
  'const re2 = /[\\]/]+/;', 'const n = one </* x */ two;', 'let p = q\n/ r / sv;', 'const tag = String.raw`a\\`b`;', 'const dz = x-- / two / y;',
  'while (go(")")) /x`/.exec(s);', "const nested = `${`${'`'}`}`;", 'const bs = "\\\\" + after2;', 'const nn = maybe! / two / y;',
  'const cmp = i < len && len > j;', 'for (let i = 0; i++<n;) go(i);', 'const kw = o.return / two / y;', '// first\n/x\'/.test(s);',
  // Generic arrows and types, which look like a tag.
  'const g1 = <T,>(v: T): T => v;', "const g2 = <T extends Row>(v: T) => v ?? 'x';", 'type Fn = <T>(x: T) => void;', 'interface I { on: <K>(k: K) => \'a\' }',
  // Page text and tags.
  "const el = <p>don't stop</p>;", '<a href="x">{\'y\'}</a>;', 'const list = <div className="a">{xs.map((i) => <b key={i}>{i}</b>)}</div>;',
  "const e = <span title='it'>it's</span>;", 'const div = <div>{a / b}</div>;', 'const cl = <div>a // not a comment</div>;',
  "const sq = <div>{\"q'\"}</div>;", 'const url = <a href="/x">https://example.com</a>;', 'const tick = <p>press ` then</p>;', 'const star = <p>a /* b</p>;',
  'const wide = <p>one\n  don\'t {name}\'s "two"\n</p>;', "const frag = <>it's <br/> {ok && <i>o'clock</i>}</>;", "const void1 = <input value='a\"b' />;",
  "const typed = <List<Row> items={rows} />;", "const paren = <b>(it's)</b>;", 'const esc = <i t="a\\" u={v} />;',
  "const note = <i /* it's */ u={v}>{/* don't */}</i>;",
  "const fn = <Row on={(e) => { go(e, `${id}'s`); }}>it's</Row>;", "const pick = cond ? <A b='c'/> : <B>`</B>;",
];
const program = (statements: readonly string[]): string => `${statements.join('\n')}\nconst sentinel = done;\n`;

/** What `lex` gets wrong about `src`; null when TypeScript does not parse it, so nothing can be said. */
function problems(src: string, jsx: boolean, lex: Lex): string[] | null {
  const fileName = jsx ? 'x.tsx' : 'x.ts';
  const compilerOptions = { target: ts.ScriptTarget.Latest, jsx: ts.JsxEmit.Preserve };
  const { diagnostics = [] } = ts.transpileModule(src, { fileName, reportDiagnostics: true, compilerOptions });
  if (diagnostics.length > 0) return null;
  const tree = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true), { code } = lex(src, jsx), out: string[] = [];
  if (code.length !== src.length || blank(code).length !== blank(src).length) return ['an offset moved'];
  if (code.split('\n').some((l, k) => l.length !== src.split('\n')[k]?.length)) return ['a line moved'];
  const hidden = (what: string, start: number, end: number): void => {
    if (code.slice(start, end).trim() !== '') out.push(`${what} read as code: ${src.slice(start, end)}`);
  };
  const comments = (at: readonly ts.CommentRange[] | undefined): void => { for (const c of at ?? []) hidden('comment', c.pos, c.end); };
  const visit = (node: ts.Node): void => {
    const start = node.getStart(tree);
    const inPage = ts.isJsxText(node) || ts.isJsxElement(node.parent ?? node) || ts.isJsxFragment(node.parent ?? node);
    if (!inPage) comments(ts.getLeadingCommentRanges(src, node.pos));
    const name = src.slice(start, node.end);
    if (ts.isIdentifier(node) && code.slice(start, node.end) !== name) out.push(`name hidden: ${name}`);
    const whole = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
    if (whole || node.kind === ts.SyntaxKind.TemplateTail) hidden('string', start + 1, node.end - 1);
    if (node.kind === ts.SyntaxKind.TemplateHead || node.kind === ts.SyntaxKind.TemplateMiddle) hidden('template', start + 1, node.end - 2);
    if (ts.isRegularExpressionLiteral(node)) hidden('regex', start + 1, src.lastIndexOf('/', node.end - 1));
    if (ts.isJsxText(node)) hidden('page text', node.pos, node.end);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return out;
}

/** Every distinct way `lex` disagrees with TypeScript over the seeded programs, each cut to its smallest program. */
function disagreements(lex: Lex): { readonly checked: number; readonly found: readonly string[] } {
  const found = new Set<string>();
  let checked = 0;
  for (const seed of SEEDS) {
    const rng = new SeededRng(seed);
    for (let k = 0; k < PROGRAMS; k++) {
      const statements = Array.from({ length: rng.int(2, 7) }, () => rng.pick(STATEMENTS));
      for (const jsx of [true, false]) {
        const first = problems(program(statements), jsx, lex);
        if (first === null) continue;
        checked++;
        const [want] = first;
        if (want === undefined) continue;
        const { minimal } = ddminShrink(statements, (some) => problems(program(some), jsx, lex)?.includes(want) === true);
        found.add(`${jsx ? 'tsx' : 'ts'}: ${want} in ${minimal.join(' | ')}`);
      }
    }
  }
  return { checked, found: [...found].toSorted() };
}

test('lexJs and TypeScript agree on what is code', () => {
  const { checked, found } = disagreements(lexJs);
  assert.ok(checked > 300, `only ${checked} programs parsed`);
  assert.deepEqual(found, []);
});

test('planted: a lexer that hides nothing, and one that hides everything, are both caught', () => {
  assert.ok(disagreements((src) => ({ code: src })).found.some((f) => f.includes('read as code')));
  assert.ok(disagreements((src) => ({ code: blank(src) })).found.some((f) => f.includes('name hidden')));
});
