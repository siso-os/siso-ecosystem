// Early cutoff: what a change to one TypeScript or JavaScript file can reach. Each file gets two SHA-256 digests. `implHash` covers every
// token and how they nest, so comments and layout do not count. `interfaceHash` covers what another module can see: the exported surface,
// and what the module does while it loads. When only the first one moves, nothing downstream has to be type-checked again.
// Its tests do have to run: `a - b` for `a + b` has the same interface and gives every caller a wrong answer.
//
// An exported type that is inferred is part of the surface through the code it is inferred from: a function without a return type counts
// with its body, and every top-level name the surface mentions counts too. In doubt a change is called wider than it is, never narrower:
// a file that does not parse, is not TypeScript or JavaScript, or meets no parser on this machine is hashed by its bytes.
//
// The limit: a test that reads another file's text (or its line numbers) sees comments. No import graph shows that: the caller names it.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type * as TS from 'typescript';

export type SemanticChange = 'none' | 'comment_only' | 'body_only' | 'interface' | 'side_effect';

export interface SemanticHash {
  /** Every token and its place in the tree, with the comments a tool obeys (a type-check directive, say). */
  readonly implHash: string;
  /** The exported surface together with what the module does while it loads. */
  readonly interfaceHash: string;
  /** The second half of `interfaceHash` alone: the statements that run on load, and which modules load with it. */
  readonly effectHash: string;
  readonly hasSideEffects: boolean;
  /** False: the file was hashed by its bytes, so any difference counts as an interface change. */
  readonly exact: boolean;
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const CODE = /\.[cm]?[jt]sx?$/i;

let parser: typeof TS | null | undefined;
/** Loaded on first use: this package's door is read on every check, and the parser is ten megabytes. */
function typescript(): typeof TS | null {
  if (parser === undefined) {
    try {
      const loaded: typeof TS = createRequire(import.meta.url)('typescript');
      parser = loaded;
    } catch { parser = null; }
  }
  return parser;
}

function kindOf(ts: typeof TS, filename: string): TS.ScriptKind {
  if (/\.tsx$/i.test(filename)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(filename)) return ts.ScriptKind.JSX;
  return /\.[cm]?js$/i.test(filename) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}

/** Comments that change what a compiler, a test runner or a bundler does. The second list reaches the modules that import the file. */
const DIRECTIVE = /@ts-|<reference|<amd-|@jsx|@(?:vitest|jest)-|[@#]__[A-Z_]+__|^#!/;
const WIDE_DIRECTIVE = /@ts-(?:no)?check|<reference|<amd-|@jsx/;
const JSDOC_WORDS = ['type', 'typedef', 'param', 'arg', 'argument', 'return', 'returns', 'callback', 'template', 'satisfies', 'extends', 'augments',
  'implements', 'import', 'enum', 'overload', 'this', 'class', 'constructor', 'property', 'prop', 'private', 'protected', 'public', 'readonly', 'override'];
const JSDOC_TYPE = new RegExp(`@(?:${JSDOC_WORDS.join('|')})\\b`);

/** Constructors and calls that, on load, only make a value. Everything else that is called counts as an effect. */
const PURE_NEW = new Set(['Map', 'Set', 'WeakMap', 'WeakSet', 'RegExp']);
const PURE_CALL = new Set(['Object.freeze', 'Symbol', 'Symbol.for']);

class Reader {
  readonly ts: typeof TS;
  readonly file: TS.SourceFile;
  /** Every top-level name: a declaration (all of them, for overloads and merged ones) or the import that brings it. */
  readonly named = new Map<string, TS.Statement[]>();
  readonly script: boolean;

  constructor(ts: typeof TS, file: TS.SourceFile, script: boolean) {
    this.ts = ts;
    this.file = file;
    this.script = script;
    for (const s of file.statements) for (const name of this.#names(s)) this.named.set(name, [...this.named.get(name) ?? [], s]);
  }

  #names(s: TS.Statement): string[] {
    const { ts } = this, out: string[] = [];
    const bind = (n: TS.BindingName): void => {
      if (ts.isIdentifier(n)) out.push(n.text);
      else for (const e of n.elements) if (ts.isBindingElement(e)) bind(e.name);
    };
    if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) bind(d.name);
    else if (ts.isImportDeclaration(s)) {
      const clause = s.importClause, given = clause?.namedBindings;
      if (clause?.name) out.push(clause.name.text);
      if (given && ts.isNamespaceImport(given)) out.push(given.name.text);
      if (given && ts.isNamedImports(given)) out.push(...given.elements.map((e) => e.name.text));
    } else if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)
      || ts.isEnumDeclaration(s) || ts.isModuleDeclaration(s) || ts.isImportEqualsDeclaration(s)) && s.name) out.push(s.name.text);
    return out;
  }

  /** The tokens below `node`, bracketed by the kind of each node: `return\nx` and `return x` have the same words and are not the same.
   *  `drop` leaves a node out; every identifier that stays is reported to `seen`. */
  words(node: TS.Node, drop: (n: TS.Node) => boolean = () => false, seen?: Set<string>): string {
    const { ts, file } = this, out: string[] = [];
    const walk = (n: TS.Node): void => {
      if (n.kind >= ts.SyntaxKind.FirstJSDocNode && n.kind <= ts.SyntaxKind.LastJSDocNode) return;
      if (drop(n)) { out.push('_'); return; }
      const children = ts.isJsxText(n) ? [] : n.getChildren(file);
      if (children.length === 0) {
        const text = ts.isJsxText(n) ? n.text : n.getText(file);
        if (ts.isIdentifier(n)) seen?.add(n.text);
        out.push(`${n.kind}:${JSON.stringify(text)}`);
        return;
      }
      out.push(`(${n.kind}`);
      for (const c of children) walk(c);
      out.push(')');
    };
    walk(node);
    return out.join(' ');
  }

  /** Every comment stands before some token, the last ones before the end of the file. */
  comments(): string[] {
    const { ts, file } = this, out: string[] = [], text = file.text;
    const read = (from: number): void => {
      for (const c of [...ts.getLeadingCommentRanges(text, from) ?? [], ...ts.getTrailingCommentRanges(text, from) ?? []]) {
        out.push(text.slice(c.pos, c.end));
      }
    };
    const walk = (n: TS.Node): void => {
      if (n.kind >= ts.SyntaxKind.FirstJSDocNode && n.kind <= ts.SyntaxKind.LastJSDocNode) return;
      const children = n.getChildren(file);
      if (children.length > 0) for (const c of children) walk(c);
      else if (!ts.isJsxText(n) && n.getStart(file) > n.pos) read(n.pos);
    };
    walk(file);
    const shebang = ts.getShebang(text);
    return shebang === undefined ? out : [shebang, ...out];
  }

  has(n: TS.Node, kind: TS.SyntaxKind): boolean {
    return this.ts.canHaveModifiers(n) && (this.ts.getModifiers(n) ?? []).some((m) => m.kind === kind);
  }

  #hidden(m: TS.ClassElement): boolean {
    return this.has(m, this.ts.SyntaxKind.PrivateKeyword) || (m.name !== undefined && this.ts.isPrivateIdentifier(m.name));
  }

  /** A literal says its own type; anything else is inferred from code that may be elsewhere in the class. */
  #literal(n: TS.Expression | undefined): boolean {
    const { ts } = this;
    if (!n) return false;
    if (ts.isPrefixUnaryExpression(n)) return this.#literal(n.operand);
    return ts.isLiteralExpression(n) || n.kind === ts.SyntaxKind.TrueKeyword || n.kind === ts.SyntaxKind.FalseKeyword;
  }

  /** A class whose every visible member says its type can lose its bodies. Otherwise a body decides a type, and all of it counts. */
  #closed(c: TS.ClassLikeDeclaration): boolean {
    const { ts } = this;
    return !this.script && c.members.every((m) => {
      if (this.#hidden(m) || ts.isConstructorDeclaration(m) || ts.isSetAccessorDeclaration(m) || ts.isIndexSignatureDeclaration(m)
        || ts.isSemicolonClassElement(m)) return true;
      if (ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m)) return m.type !== undefined;
      return ts.isPropertyDeclaration(m) && (m.type !== undefined || this.#literal(m.initializer));
    });
  }

  /** Is this the body of a function whose type stands in its signature? */
  readonly body = (n: TS.Node): boolean => {
    const { ts } = this, p = n.parent;
    if (this.script || !p || !ts.isFunctionLike(p) || !('body' in p) || p.body !== n) return false;
    if (ts.isClassLike(p.parent)) return this.#closed(p.parent);
    return ts.isConstructorDeclaration(p) || ts.isSetAccessorDeclaration(p) || p.type !== undefined;
  };

  /** Does running this expression or declaration do more than make a value? Bodies of functions do not run on load. */
  effect(n: TS.Node): boolean {
    const { ts } = this;
    if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return false;
    if (ts.isFunctionLike(n) && !ts.isClassElement(n)) return false;
    if (ts.isClassElement(n)) {
      if (ts.isClassStaticBlockDeclaration(n) || (ts.canHaveDecorators(n) && ts.getDecorators(n)?.length)) return true;
      if (n.name && ts.isComputedPropertyName(n.name) && this.effect(n.name.expression)) return true;
      return ts.isPropertyDeclaration(n) && this.has(n, ts.SyntaxKind.StaticKeyword) && n.initializer !== undefined && this.effect(n.initializer);
    }
    if (ts.isClassLike(n) && ts.getDecorators(n)?.length) return true;
    if (ts.isNewExpression(n) && !PURE_NEW.has(n.expression.getText(this.file))) return true;
    if (ts.isCallExpression(n) && !PURE_CALL.has(n.expression.getText(this.file))) return true;
    if (ts.isTaggedTemplateExpression(n) || ts.isAwaitExpression(n) || ts.isDeleteExpression(n) || ts.isPostfixUnaryExpression(n)) return true;
    if (ts.isPrefixUnaryExpression(n) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)) return true;
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true;
    return ts.forEachChild(n, (c) => this.effect(c) || undefined) ?? false;
  }

  /** `if (import.meta.main) …` never runs in a module that somebody imports. */
  #onlyAsProgram(s: TS.Statement): boolean {
    return this.ts.isIfStatement(s) && !s.elseStatement && s.expression.getText(this.file) === 'import.meta.main';
  }

  runs(s: TS.Statement): boolean {
    const { ts } = this;
    if (this.#onlyAsProgram(s) || ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s) || ts.isFunctionDeclaration(s)
      || ts.isImportDeclaration(s) || ts.isExportDeclaration(s) || ts.isEmptyStatement(s)) return false;
    if (this.has(s, ts.SyntaxKind.DeclareKeyword)) return false;
    if (ts.isVariableStatement(s) || ts.isClassDeclaration(s) || ts.isEnumDeclaration(s) || ts.isExportAssignment(s)) return this.effect(s);
    return true;
  }

  /** The modules that load with this one, in order: another one, or another order, is another load. */
  loads(): string[] {
    const { ts } = this, out: string[] = [];
    for (const s of this.file.statements) {
      if (ts.isImportDeclaration(s)) {
        const c = s.importClause, given = c?.namedBindings;
        const types = c !== undefined && c.getChildren(this.file).some((x) => x.kind === ts.SyntaxKind.TypeKeyword);
        const noValue = given && ts.isNamedImports(given) && !c?.name && given.elements.length > 0 && given.elements.every((e) => e.isTypeOnly);
        // `import { type A } from 'x'` still loads x when nothing rewrites it, and does not when something does: both are told apart.
        if (!types) out.push(`${noValue ? 'maybe ' : ''}${s.moduleSpecifier.getText(this.file)}`);
      } else if (ts.isExportDeclaration(s) && !s.isTypeOnly && s.moduleSpecifier) out.push(s.moduleSpecifier.getText(this.file));
    }
    return out;
  }

  exported(s: TS.Statement): boolean {
    const { ts } = this;
    return ts.isExportDeclaration(s) || ts.isExportAssignment(s) || this.has(s, ts.SyntaxKind.ExportKeyword)
      // `declare global` and `declare module 'x'` reach every other file without being exported.
      || (ts.isModuleDeclaration(s) && (ts.isStringLiteral(s.name) || s.name.text === 'global'));
  }

  /** The statements in `from` and, through the names they mention, all they rest on. Order in the file does not matter. */
  closure(from: readonly TS.Statement[], drop: (n: TS.Node) => boolean): string {
    const done = new Map<TS.Statement, string>(), left = [...from];
    for (let s = left.pop(); s !== undefined; s = left.pop()) {
      if (done.has(s)) continue;
      const seen = new Set<string>();
      done.set(s, this.words(s, drop, seen));
      for (const name of seen) left.push(...this.named.get(name) ?? []);
    }
    return [...done.values()].toSorted().join('\n');
  }
}

const rough = (source: string): SemanticHash => {
  const h = sha(source);
  return { implHash: h, interfaceHash: h, effectHash: h, hasSideEffects: true, exact: false };
};

/** Did the parser meet an error? The list is on every parsed file, though not in the public types. */
const broken = (file: TS.SourceFile): boolean => {
  const found: unknown = Reflect.get(file, 'parseDiagnostics');
  return !Array.isArray(found) || found.length > 0;
};

export function computeSemanticHash(source: string, filename: string): SemanticHash {
  const ts = CODE.test(filename) ? typescript() : null;
  if (!ts) return rough(source);
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, kindOf(ts, filename));
  if (broken(file)) return rough(source);
  const script = /\.[cm]?jsx?$/i.test(filename), r = new Reader(ts, file, script);
  const comments = r.comments().filter((c) => DIRECTIVE.test(c) || (script && JSDOC_TYPE.test(c)));
  const implHash = sha(JSON.stringify([r.words(file), comments]));
  const wide = comments.filter((c) => WIDE_DIRECTIVE.test(c) || (script && JSDOC_TYPE.test(c)));
  const running = file.statements.filter((s) => r.runs(s)), whole = (): boolean => false;
  // What runs on load is taken with every body it may call, in the order it runs.
  const effectHash = sha(JSON.stringify([r.loads(), running.map((s) => r.words(s)), r.closure(running, whole)]));
  // A file that imports and exports nothing shares its names with every other file.
  const surface = ts.isExternalModule(file) ? r.closure(file.statements.filter((s) => r.exported(s)), r.body) : implHash;
  return { implHash, interfaceHash: sha(JSON.stringify([surface, wide, effectHash])), effectHash, hasSideEffects: running.length > 0, exact: true };
}

/** How far the difference between two versions of a file can reach. */
export function classifyChange(before: string, after: string, filename: string): SemanticChange {
  if (before === after) return 'none';
  const a = computeSemanticHash(before, filename), b = computeSemanticHash(after, filename);
  if (!a.exact || !b.exact) return 'interface';
  if (a.implHash === b.implHash) return 'comment_only';
  if (a.effectHash !== b.effectHash) return 'side_effect';
  return a.interfaceHash === b.interfaceHash ? 'body_only' : 'interface';
}

/** Do the module's own tests, and those known to run it, have to run again? */
export const shouldRunDirectTests = (change: SemanticChange): boolean => change !== 'none' && change !== 'comment_only';

export interface DependentOptions {
  /** This test reads source files as text, so it sees comments. */
  readonly isSourceReadingMetaTest?: boolean;
}

/** Does a module that imports this one, directly or through others, have to be type-checked or tested again?
 *  `typecheck` stops at a changed body: `body_only` is only said when no exported type is inferred from what changed.
 *  `runtime-test` never does, whatever the interface: only a record of what a test loaded can narrow that (selectImpactedTests). */
export function shouldInvalidateDependents(change: SemanticChange, target: 'typecheck' | 'runtime-test', opts: DependentOptions = {}): boolean {
  if (shouldRunDirectTests(change)) return target === 'runtime-test' || change !== 'body_only';
  return target === 'runtime-test' && opts.isSourceReadingMetaTest === true;
}
