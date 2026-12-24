// reach: which top-level functions of a file are pure, and the text of one with everything it uses, ready to run on its
// own. A function is out of reach for a NAMED reason; what this file does not know is a reason too, never a guess.
import type ts from 'typescript';

export interface Unit {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly kind: 'function' | 'value';
  readonly at: ts.Node;
  readonly fn: ts.SignatureDeclaration | undefined;
  readonly why: Set<string>;
  readonly node: Map<string, string>;
  readonly uses: Map<Unit, ts.Identifier[]>;
  writes: boolean;
  /** It asks what time it is: the time is then an input like any other. */ clock: boolean;
}
export interface Slice {
  readonly js: string;
  /** The TypeScript it comes from: `toldOf` makes the telling one of it. */ readonly whole: string;
  readonly numbers: readonly number[];
  readonly strings: readonly string[];
  readonly regexes: readonly string[];
  readonly lists: readonly (readonly (string | number)[])[];
  readonly names: readonly string[];
  readonly writes: boolean;
  readonly clock: boolean;
}

const GLOBALS = new Set([
  'undefined',
  'NaN',
  'Infinity',
  'Math',
  'JSON',
  'Object',
  'Array',
  'String',
  'Number',
  'Boolean',
  'BigInt',
  'Date',
  'RegExp',
  'Map',
  'Set',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
  'encodeURIComponent',
  'decodeURIComponent',
  'encodeURI',
  'decodeURI',
  'Intl',
  'structuredClone',
  'URL',
  'URLSearchParams',
  'TextEncoder',
  'TextDecoder',
  'Uint8Array',
  'Uint16Array',
  'Uint32Array',
  'Int32Array',
  'Float64Array',
  'DataView',
  'ArrayBuffer',
  'Buffer',
  'atob',
  'btoa',
]);
// Parts of node that answer from their inputs alone.
const NODE_PURE: Readonly<Record<string, ReadonlySet<string>>> = {
  path: new Set(['join', 'dirname', 'basename', 'extname', 'relative', 'normalize', 'isAbsolute', 'parse', 'format', 'sep', 'delimiter', 'posix']),
  crypto: new Set(['createHash', 'createHmac', 'timingSafeEqual']),
  util: new Set(['isDeepStrictEqual', 'stripVTControlCharacters', 'inspect', 'format']),
};
// The same call can give another answer tomorrow.
const MOVING = new Set(['Math.random']);
const CHANGES = new Set([
  'push',
  'pop',
  'shift',
  'unshift',
  'splice',
  'sort',
  'reverse',
  'fill',
  'copyWithin',
  'set',
  'add',
  'delete',
  'clear',
  'append',
  'setTime',
  'setDate',
  'setUTCDate',
  'setMonth',
  'setUTCMonth',
  'setFullYear',
  'setUTCFullYear',
  'setHours',
  'setUTCHours',
  'setMinutes',
  'setUTCMinutes',
  'setSeconds',
  'setUTCSeconds',
  'setMilliseconds',
  'setUTCMilliseconds',
]);

export class Reach {
  readonly units = new Map<ts.Node, Unit>();
  private readonly t: typeof ts;
  private readonly program: ts.Program;
  readonly checker: ts.TypeChecker;
  private readonly nameOf: (sf: ts.SourceFile) => string;
  private readonly read = new Set<ts.SourceFile>();

  constructor(t: typeof ts, program: ts.Program, nameOf: (sf: ts.SourceFile) => string) {
    this.t = t;
    this.program = program;
    this.nameOf = nameOf;
    this.checker = program.getTypeChecker();
  }

  /** The top-level functions and values of one file; what they use in other files is read as it is met. */
  file(sf: ts.SourceFile): Unit[] {
    this.collect(sf);
    const own = [...this.units.values()].filter((u) => u.at.getSourceFile() === sf);
    // Out of reach travels from what is used to what uses it.
    for (const u of own) {
      const all = new Set<Unit>();
      const go = (v: Unit): void => {
        if (all.has(v)) return;
        all.add(v);
        for (const w of v.uses.keys()) go(w);
      };
      go(u);
      for (const v of all) {
        if (v === u) continue;
        if (v.writes) u.writes = true;
        if (v.clock) u.clock = true;
        for (const w of v.why) if (!w.startsWith('uses ')) u.why.add(`uses ${v.name}: ${w}`);
        for (const [k, x] of v.node) if ((u.node.get(k) ?? x) !== x) u.why.add(`two parts of node under the one name ${k}`);
      }
    }
    return own;
  }

  private collect(sf: ts.SourceFile): void {
    if (this.read.has(sf)) return;
    this.read.add(sf);
    const { t } = this,
      fresh: Unit[] = [];
    const add = (at: ts.Node, name: string, kind: Unit['kind'], fn: ts.SignatureDeclaration | undefined): Unit => {
      const u: Unit = {
        file: this.nameOf(sf),
        name,
        line: sf.getLineAndCharacterOfPosition(at.getStart(sf)).line + 1,
        kind,
        at,
        fn,
        why: new Set(),
        node: new Map(),
        uses: new Map(),
        writes: false,
        clock: false,
      };
      this.units.set(at, u);
      fresh.push(u);
      return u;
    };
    for (const st of sf.statements) {
      if (t.isFunctionDeclaration(st) && st.body && st.name) add(st, st.name.text, 'function', st);
      else if (t.isEnumDeclaration(st) || (t.isClassDeclaration(st) && st.name)) add(st, st.name?.text ?? '', 'value', undefined);
      else if (t.isVariableStatement(st))
        for (const d of st.declarationList.declarations) {
          let init = d.initializer;
          while (init && (t.isParenthesizedExpression(init) || t.isAsExpression(init) || t.isSatisfiesExpression(init))) init = init.expression;
          const fn = init && (t.isArrowFunction(init) || t.isFunctionExpression(init)) ? init : undefined;
          const u = add(d, d.name.getText(sf), fn ? 'function' : 'value', fn);
          if ((st.declarationList.flags & t.NodeFlags.Const) === 0) u.why.add('a module variable that changes');
          if (!t.isIdentifier(d.name)) u.why.add('a module value taken apart by a pattern');
          if (!d.initializer) u.why.add('a value that is only declared');
        }
    }
    for (const u of fresh) this.walkUnit(u);
  }

  private walkUnit(u: Unit): void {
    const { t, checker, program } = this,
      K = t.SyntaxKind;
    const no = (why: string): void => {
      u.why.add(why);
    };
    const home = u.at.getSourceFile();
    const inside = (d: ts.Node): boolean => d.getSourceFile() === home && d.pos >= u.at.pos && d.end <= u.at.end;
    const lib = (d: ts.Node): boolean => program.isSourceFileDefaultLibrary(d.getSourceFile());
    const target = (id: ts.Identifier): ts.Node | undefined => {
      let sym = t.isShorthandPropertyAssignment(id.parent) ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
      if (sym && sym.flags & t.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
      return sym?.valueDeclaration ?? sym?.declarations?.[0];
    };
    /** A pure part of node, by its import: the piece of code then takes it from node itself. */
    const fromNode = (id: ts.Identifier): boolean => {
      const by = checker.getSymbolAtLocation(id)?.declarations?.[0];
      let up: ts.Node | undefined = by;
      while (up && !t.isImportDeclaration(up)) up = up.parent;
      if (!by || !up || !t.isStringLiteral(up.moduleSpecifier)) return false;
      const mod = up.moduleSpecifier.text.replace(/^node:/, ''),
        pure = NODE_PURE[mod];
      if (!pure) return false;
      const whole = !t.isImportSpecifier(by);
      const asked = whole
        ? t.isPropertyAccessExpression(id.parent) && id.parent.expression === id
          ? id.parent.name.text
          : ''
        : (by.propertyName ?? by.name).text;
      if (!pure.has(asked)) return false;
      u.node.set(id.text, `process.getBuiltinModule('node:${mod}')${whole ? '' : `.${asked}`}`);
      return true;
    };
    const name = (id: ts.Identifier): void => {
      const d = target(id);
      if (d && inside(d)) return;
      if (!d || d.getSourceFile().isDeclarationFile) {
        if (GLOBALS.has(id.text) && !checker.getSymbolAtLocation(id)?.declarations?.some((x) => t.isImportSpecifier(x))) return;
        if (fromNode(id)) return;
        no(
          !d
            ? `the unknown name ${id.text}`
            : lib(d)
              ? `the global ${id.text}`
              : /@types\/node\//.test(d.getSourceFile().fileName)
                ? `node itself (${id.text})`
                : `a package (${id.text})`,
        );
        return;
      }
      if (t.isSourceFile(d)) {
        no(`a whole module as a value (${id.text})`);
        return;
      }
      this.collect(d.getSourceFile());
      const other = this.units.get(d);
      if (!other) {
        no(`${id.text}, which is no plain function or value`);
        return;
      }
      const list = u.uses.get(other) ?? [];
      list.push(id);
      u.uses.set(other, list);
    };
    /** What a write reaches: something made inside is fine, a module's value is not, a parameter is part of the answer. */
    const written = (e: ts.Expression): void => {
      u.writes = true;
      let root: ts.Expression = e;
      while (
        t.isPropertyAccessExpression(root) ||
        t.isElementAccessExpression(root) ||
        t.isCallExpression(root) ||
        t.isParenthesizedExpression(root) ||
        t.isNonNullExpression(root) ||
        t.isAsExpression(root)
      )
        root = root.expression;
      if (t.isIdentifier(root)) {
        const d = target(root);
        if (d && !inside(d) && !d.getSourceFile().isDeclarationFile) no(`changes the module's ${root.text}`);
      }
    };
    const walk = (n: ts.Node): void => {
      if ((t.isTypeNode(n) && !t.isExpressionWithTypeArguments(n)) || t.isTypeAliasDeclaration(n) || t.isInterfaceDeclaration(n)) return;
      if (n.kind === K.AwaitExpression || n.kind === K.AsyncKeyword) no('async');
      if (n.kind === K.YieldExpression || (t.isFunctionLike(n) && 'asteriskToken' in n && n.asteriskToken)) no('a generator');
      if (n.kind === K.ThisKeyword && !t.isClassLike(u.at)) no('this');
      if (t.isClassLike(n) && n !== u.at) {
        no('a class inside a function');
        return;
      }
      if (t.isHeritageClause(n) && n.token === K.ImplementsKeyword) return;
      if (t.isPropertyDeclaration(n)) {
        if (n.initializer) walk(n.initializer);
        return;
      }
      if (t.isDecorator(n)) no('a decorator');
      if (t.isExpressionWithTypeArguments(n)) {
        walk(n.expression);
        return;
      }
      if (t.isJsxElement(n) || t.isJsxSelfClosingElement(n) || t.isJsxFragment(n)) {
        no('jsx');
        return;
      }
      if (t.isMetaProperty(n)) no('import.meta');
      if (t.isDeleteExpression(n)) written(n.expression);
      if (t.isBinaryExpression(n) && n.operatorToken.kind >= K.FirstAssignment && n.operatorToken.kind <= K.LastAssignment) written(n.left);
      if ((t.isPrefixUnaryExpression(n) || t.isPostfixUnaryExpression(n)) && (n.operator === K.PlusPlusToken || n.operator === K.MinusMinusToken))
        written(n.operand);
      if (t.isNewExpression(n) && t.isIdentifier(n.expression) && n.expression.text === 'Date' && !n.arguments?.length) u.clock = true;
      if (t.isCallExpression(n)) {
        if (n.expression.kind === K.ImportKeyword) no('import()');
        if (t.isIdentifier(n.expression) && n.expression.text === 'Date') no('the clock as a text (Date())');
        if (t.isPropertyAccessExpression(n.expression) && CHANGES.has(n.expression.name.text)) written(n.expression.expression);
        if (t.isPropertyAccessExpression(n.expression) && n.expression.getText(home) === 'Object.assign' && n.arguments[0]) written(n.arguments[0]);
      }
      if (t.isPropertyAccessExpression(n)) {
        walk(n.expression);
        if (MOVING.has(`${n.expression.getText(home)}.${n.name.text}`)) no('chance (Math.random)');
        if (n.name.text === 'now' && n.expression.getText(home) === 'Date') u.clock = true;
        const d = checker.getSymbolAtLocation(n.name)?.declarations?.[0];
        if (d && !lib(d) && d.getSourceFile().isDeclarationFile && !/@types\/node\//.test(d.getSourceFile().fileName)) no(`a package (.${n.name.text})`);
        return;
      }
      if (t.isPropertyAssignment(n)) {
        if (t.isComputedPropertyName(n.name)) walk(n.name.expression);
        walk(n.initializer);
        return;
      }
      if (t.isMethodDeclaration(n) || t.isAccessor(n)) {
        if (n.kind !== K.MethodDeclaration && !n.body) return;
        if (n.body) {
          for (const p of n.parameters) walk(p);
          walk(n.body);
        }
        return;
      }
      if (t.isBindingElement(n)) {
        if (n.propertyName && t.isComputedPropertyName(n.propertyName)) walk(n.propertyName.expression);
        if (n.initializer) walk(n.initializer);
        if (!t.isIdentifier(n.name)) walk(n.name);
        return;
      }
      if (t.isEnumMember(n)) {
        if (n.initializer) walk(n.initializer);
        return;
      }
      if (t.isIdentifier(n)) {
        if (!t.isLabeledStatement(n.parent) && !t.isBreakOrContinueStatement(n.parent)) name(n);
        return;
      }
      t.forEachChild(n, walk);
    };
    walk(u.at);
  }

  /** The function with all it uses, as one piece of JavaScript that gives the function back. */
  slice(u: Unit): Slice {
    const { t } = this,
      order: Unit[] = [],
      seen = new Set<Unit>();
    const visit = (v: Unit): void => {
      if (seen.has(v)) return;
      seen.add(v);
      for (const w of v.uses.keys()) visit(w);
      order.push(v);
    };
    visit(u);
    const names = new Map(order.map((v, i) => [v, `${v.name.replace(/\W/g, '_')}$${i}`]));
    const numbers = new Set<number>(),
      strings = new Set<string>(),
      regexes = new Set<string>(),
      props = new Set<string>(),
      lists = new Map<string, (string | number)[]>();
    const look = (n: ts.Node): void => {
      if (t.isTypeNode(n) && !t.isExpressionWithTypeArguments(n)) return;
      if (t.isNumericLiteral(n)) numbers.add(Number(n.text.replaceAll('_', '')));
      else if (t.isStringLiteralLike(n) || t.isTemplateHead(n) || t.isTemplateMiddleOrTemplateTail(n)) {
        if (n.text.length < 80) strings.add(n.text);
      } else if (t.isRegularExpressionLiteral(n)) regexes.add(n.text);
      else if (t.isArrayLiteralExpression(n) && n.elements.length > 1 && lists.size < 40) {
        const l = n.elements.map((e) => (t.isStringLiteralLike(e) ? e.text : t.isNumericLiteral(e) ? Number(e.text) : undefined));
        if (l.every((e) => e !== undefined)) lists.set(JSON.stringify(l), l);
      } else if (t.isPropertyAccessExpression(n)) props.add(n.name.text);
      t.forEachChild(n, look);
    };
    const text = order
      .map((v) => {
        const sf = v.at.getSourceFile(),
          from = v.at.getStart(sf),
          edits: { at: number; end: number; put: string }[] = [];
        look(v.at);
        for (const [w, ids] of v.uses)
          for (const id of ids) {
            const put = names.get(w) ?? '';
            edits.push({ at: id.getStart(sf), end: id.end, put: t.isShorthandPropertyAssignment(id.parent) ? `${id.text}: ${put}` : put });
          }
        const own = names.get(v) ?? '';
        const id = (v.at as ts.FunctionDeclaration | ts.VariableDeclaration | ts.ClassDeclaration).name;
        if (id) edits.push({ at: id.getStart(sf), end: id.end, put: own });
        // A function that calls itself uses the name inside its own node.
        const selfs = (n: ts.Node): void => {
          if (t.isIdentifier(n) && n !== id && n.text === v.name && this.isSelf(n, v))
            edits.push({ at: n.getStart(sf), end: n.end, put: t.isShorthandPropertyAssignment(n.parent) ? `${n.text}: ${own}` : own });
          t.forEachChild(n, selfs);
        };
        selfs(v.at);
        let out = sf.text.slice(from, v.at.end);
        for (const e of [...edits].toSorted((a, b) => b.at - a.at)) out = out.slice(0, e.at - from) + e.put + out.slice(e.end - from);
        if (t.isVariableDeclaration(v.at)) return `const ${out};`;
        return out.replace(/^(?:\s*(?:export|default|declare|const(?=\s+enum))\s+)+/, '');
      })
      .join('\n');
    const node = new Map(order.flatMap((v) => [...v.node]));
    const whole = `${[...node].map(([k, v]) => `const ${k} = ${v};\n`).join('')}${text}\nreturn_(${names.get(u) ?? ''});`;
    const js = asJs(t, whole);
    return {
      js,
      whole,
      numbers: [...numbers],
      strings: [...strings],
      regexes: [...regexes],
      lists: [...lists.values()],
      names: [...props],
      writes: u.writes,
      clock: u.clock,
    };
  }

  private isSelf(id: ts.Identifier, v: Unit): boolean {
    const { t } = this;
    if ((t.isPropertyAccessExpression(id.parent) && id.parent.name === id) || (t.isPropertyAssignment(id.parent) && id.parent.name === id)) return false;
    const sym = t.isShorthandPropertyAssignment(id.parent) ? this.checker.getShorthandAssignmentValueSymbol(id.parent) : this.checker.getSymbolAtLocation(id);
    return sym?.valueDeclaration === v.at;
  }
}

function asJs(t: typeof ts, whole: string, before: ts.TransformerFactory<ts.SourceFile>[] = []): string {
  return t
    .transpileModule(whole, { transformers: { before }, compilerOptions: { target: t.ScriptTarget.ESNext, module: t.ModuleKind.ESNext, removeComments: true } })
    .outputText.replace(/return_\((\S+)\);\s*$/, 'return $1;');
}
/** Where `mine` is not `other`: from the first letter that differs to the last. */
export function changedPart(mine: string, other: string): readonly [from: number, to: number] {
  let from = 0,
    back = 0;
  const most = Math.min(mine.length, other.length);
  while (from < most && mine[from] === other[from]) from++;
  while (back < most - from && mine[mine.length - 1 - back] === other[other.length - 1 - back]) back++;
  return [from, mine.length - back];
}
/**
 * The same program, telling `$$` which way each choice went, what was compared, and when it came to the changed part.
 * `placed` is false when that part is no code of a function, a constant for instance.
 */
export function toldOf(t: typeof ts, whole: string, part: readonly [number, number]): { readonly js: string; readonly placed: boolean } {
  const probe = { placed: false },
    js = asJs(t, whole, [telling(t, part, probe)]);
  return { js, placed: probe.placed };
}

/** The smallest piece around the changed part that `$$.c(...)` can stand around, or the statement it can stand before. */
function spotOf(t: typeof ts, root: ts.SourceFile, [from, to]: readonly [number, number]): ts.Node | undefined {
  const K = t.SyntaxKind;
  let best: ts.Node | undefined,
    inFunction = false;
  const holds = (n: ts.Node): boolean => n.getStart(root) <= from && n.end >= to;
  const look = (n: ts.Node, up: ts.Node | undefined, within: boolean): void => {
    if (!holds(n) || t.isTypeNode(n)) return;
    const own = within || (t.isFunctionLike(n) && 'body' in n && n.body !== undefined && holds(n.body));
    if (own && up) {
      const chain =
        t.isOptionalChain(n) || ((t.isPropertyAccessExpression(up) || t.isElementAccessExpression(up) || t.isCallExpression(up)) && up.expression === n);
      const target =
        (t.isBinaryExpression(up) && up.left === n && up.operatorToken.kind >= K.FirstAssignment && up.operatorToken.kind <= K.LastAssignment) ||
        t.isPrefixUnaryExpression(up) ||
        t.isPostfixUnaryExpression(up) ||
        t.isDeleteExpression(up);
      const name =
        (t.isPropertyAccessExpression(up) && up.name === n) ||
        ('name' in up && up.name === n) ||
        t.isShorthandPropertyAssignment(up) ||
        t.isBindingElement(up) ||
        (t.isTaggedTemplateExpression(up) && up.template === n) ||
        t.isLabeledStatement(up) ||
        t.isBreakOrContinueStatement(up);
      if (t.isExpression(n) && !chain && !target && !name && !t.isSpreadElement(n) && !t.isOmittedExpression(n)) {
        best = n;
        inFunction = true;
      } else if (t.isBlock(n)) {
        const st = n.statements.find((x) => x.end > from);
        if (st) {
          best = st;
          inFunction = true;
        }
      }
    }
    t.forEachChild(n, (c) => {
      look(c, n, own);
    });
  };
  look(root, undefined, false);
  return inFunction ? best : undefined;
}

const ASKS = new Set(['includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf', 'has', 'get', 'split', 'localeCompare']);
/**
 * Puts `$$.b(n, x)` around what a choice hangs on, `$$.e(n, a, b)` in place of `a === b` and `$$.w(x)` around what is
 * looked for. Each gives its value back as it was.
 */
function telling(t: typeof ts, part: readonly [number, number], probe: { placed: boolean }): ts.TransformerFactory<ts.SourceFile> {
  const K = t.SyntaxKind,
    f = t.factory;
  let n = 0;
  const call = (name: string, args: ts.Expression[]): ts.Expression =>
    f.createCallExpression(f.createPropertyAccessExpression(f.createIdentifier('$$'), name), undefined, args);
  const branch = (e: ts.Expression): ts.Expression => call('b', [f.createNumericLiteral(n++), e]);
  return (ctx) => (root) => {
    const spot = spotOf(t, root, part);
    probe.placed = spot !== undefined;
    const visit = (node: ts.Node): ts.Node | ts.Node[] => {
      const done = change(node);
      if (node !== spot) return done;
      return t.isExpression(node) ? call('c', [done as ts.Expression]) : [f.createExpressionStatement(call('c', [])), done];
    };
    const change = (node: ts.Node): ts.Node => {
      if (t.isTypeNode(node)) return node;
      const x = t.visitEachChild(node, visit, ctx);
      if (t.isIfStatement(x)) return f.updateIfStatement(x, branch(x.expression), x.thenStatement, x.elseStatement);
      if (t.isConditionalExpression(x)) return f.updateConditionalExpression(x, branch(x.condition), x.questionToken, x.whenTrue, x.colonToken, x.whenFalse);
      if (t.isWhileStatement(x)) return f.updateWhileStatement(x, branch(x.expression), x.statement);
      if (t.isBinaryExpression(x)) {
        const o = x.operatorToken.kind;
        if (o === K.EqualsEqualsEqualsToken || o === K.ExclamationEqualsEqualsToken) {
          const e = call('e', [f.createNumericLiteral(n++), x.left, x.right]);
          return o === K.EqualsEqualsEqualsToken ? e : f.createLogicalNot(e);
        }
        if (o === K.LessThanToken || o === K.LessThanEqualsToken || o === K.GreaterThanToken || o === K.GreaterThanEqualsToken)
          return call('b', [f.createNumericLiteral(n++), f.createBinaryExpression(call('w', [x.left]), x.operatorToken, call('w', [x.right]))]);
        if (o === K.AmpersandAmpersandToken || o === K.BarBarToken || o === K.QuestionQuestionToken)
          return f.updateBinaryExpression(x, branch(x.left), x.operatorToken, x.right);
      }
      const first = t.isCallExpression(x) ? x.arguments[0] : undefined;
      if (t.isCallExpression(x) && first && !t.isSpreadElement(first) && t.isPropertyAccessExpression(x.expression) && ASKS.has(x.expression.name.text))
        return f.updateCallExpression(x, x.expression, x.typeArguments, [call('w', [first]), ...x.arguments.slice(1)]);
      if (t.isCallExpression(x) && t.isPropertyAccessExpression(x.expression) && x.expression.name.text === 'test') return branch(x);
      return x;
    };
    return t.visitEachChild(root, visit, ctx);
  };
}
