// Drop-in `oxc-transform-react` transform API, batch compiler, and Vite plugin tests.
// Covers: fail-closed missing native binding, real Rust `oxc-parser` + `esbuild` parity across all 29 React TSX fixtures,
// automatic JSX runtime, v3 source map preservation, deterministic batch ordering, and planted broken-TSX syntax tests.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import {
  buildNativeOptions,
  compileReactFast,
  createOxcSyntaxValidator,
  inferLang,
  OXC_REACT_PACKAGE,
  OXC_REACT_PINNED_VERSION,
  oxcReactCompiler,
  OxcReactTransformError,
  resolveOxcReactBinding,
  shouldTransformId,
  stripQuery,
  transformOxcReact,
  transformOxcReactBatch,
  viteOxcReact,
  type OxcBindingTransformFn,
  type OxcReactBatchItem,
  type OxcReactLang,
} from './index.ts';

const box = mkdtempSync(join(tmpdir(), 'vite-oxc-react-test-'));
after(() => { rmSync(box, { recursive: true, force: true }); });

const req = createRequire(import.meta.url);
const esbuildModule: unknown = req('esbuild');
const esbuildTransform = isRecord(esbuildModule) && typeof esbuildModule['transformSync'] === 'function'
  ? esbuildModule['transformSync']
  : assert.fail('esbuild.transformSync is required for parity tests');

const validateWithOxc = createOxcSyntaxValidator();

/**
 * Test binding implementing `oxc-transform-react`'s exact `transformSync` contract using real Rust `oxc-parser`
 * (for strict TSX/JSX syntax error reporting) and `esbuild` (for TS stripping, JSX runtime lowering, and v3 sourcemaps).
 */
function makeParityBinding(seen?: Readonly<Record<string, unknown>>[]): OxcBindingTransformFn {
  return (filename, source, options) => {
    seen?.push(options);
    const rawLang = options['lang'];
    const lang: OxcReactLang = rawLang === 'js' || rawLang === 'jsx' || rawLang === 'ts' || rawLang === 'tsx'
      ? rawLang
      : inferLang(filename);
    const syntaxErrors = validateWithOxc(filename, source, lang);
    if (syntaxErrors.length > 0) {
      return { fatal: true, code: '', errors: syntaxErrors };
    }
    const jsxOpt = options['jsx'];
    const preserve = jsxOpt === 'preserve';
    const dev = isRecord(jsxOpt) && jsxOpt['development'] === true;
    const runtime = isRecord(jsxOpt) && jsxOpt['runtime'] === 'classic' ? 'transform' : 'automatic';
    const jsx = preserve ? 'preserve' : runtime;
    const sourcemap = options['sourcemap'] !== false;
    const out: unknown = Reflect.apply(esbuildTransform, esbuildModule, [
      source,
      {
        loader: lang,
        jsx,
        jsxDev: !preserve && runtime === 'automatic' && dev,
        sourcemap: sourcemap ? 'external' : false,
        sourcefile: filename,
        format: 'esm',
        target: 'es2022',
      },
    ]);
    if (!isRecord(out) || typeof out['code'] !== 'string') {
      throw new Error('esbuild returned unexpected shape');
    }
    const mapText = typeof out['map'] === 'string' && out['map'] !== '' ? out['map'] : undefined;
    return {
      fatal: false,
      code: out['code'],
      ...(mapText === undefined ? {} : { map: parseJson(mapText) }),
      errors: [],
    };
  };
}

const fixturesDir = new URL('fixtures/react/', import.meta.url);
const fixtureItems: readonly OxcReactBatchItem[] = readdirSync(fixturesDir)
  .filter((name) => name.endsWith('.tsx.txt'))
  .toSorted()
  .map((name) => ({
    file: `src/fixtures/${name.slice(0, -'.txt'.length)}`,
    source: readFileSync(new URL(name, fixturesDir), 'utf8'),
  }));

test('fails closed with a clear diagnostic when the oxc-transform-react native binding is not installed', () => {
  const emptyProject = join(box, 'empty-app');
  mkdirSync(emptyProject, { recursive: true });
  writeFileSync(join(emptyProject, 'package.json'), '{"name":"empty-app"}\n');

  const isMissingBinding = (error: unknown): boolean =>
    error instanceof OxcReactTransformError
    && error.code === 'OXC_BINDING_MISSING'
    && error.message.includes(OXC_REACT_PACKAGE)
    && error.message.includes(OXC_REACT_PINNED_VERSION)
    && error.message.includes('Refusing to fall back silently');

  assert.throws(() => resolveOxcReactBinding(emptyProject), isMissingBinding);
  assert.throws(
    () => transformOxcReact('src/App.tsx', 'export const App = () => <div />;', { cwd: emptyProject }),
    (error: unknown) => isMissingBinding(error) && error instanceof OxcReactTransformError && error.file === 'src/App.tsx',
  );
  assert.throws(
    () => transformOxcReactBatch([{ file: 'src/App.tsx', source: 'export const App = () => <div />;' }], { cwd: emptyProject }),
    isMissingBinding,
  );
  assert.throws(
    () => oxcReactCompiler({ cwd: emptyProject }).compile('src/App.tsx', 'export const App = () => <div />;'),
    isMissingBinding,
  );

  const plugin = viteOxcReact({ cwd: emptyProject });
  assert.throws(() => plugin.buildStart(), isMissingBinding);
  assert.throws(() => plugin.transform('export const App = () => <div />;', 'src/App.tsx'), isMissingBinding);

  // Even when a package directory exists under node_modules, an invalid export shape still fails closed.
  const brokenPkgDir = join(box, 'broken-binding-app', 'node_modules', OXC_REACT_PACKAGE);
  mkdirSync(brokenPkgDir, { recursive: true });
  writeFileSync(join(box, 'broken-binding-app', 'package.json'), '{"name":"broken-binding-app"}\n');
  writeFileSync(join(brokenPkgDir, 'package.json'), '{"name":"oxc-transform-react","main":"index.cjs"}\n');
  writeFileSync(join(brokenPkgDir, 'index.cjs'), 'module.exports = { transformSync: "not-a-fn" };\n');
  assert.throws(() => resolveOxcReactBinding(join(box, 'broken-binding-app')), isMissingBinding);
});

test('resolves an installed oxc-transform-react binding from a project root via configResolved', () => {
  const clientApp = join(box, 'client-app');
  const pkgDir = join(clientApp, 'node_modules', OXC_REACT_PACKAGE);
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(clientApp, 'package.json'), '{"name":"client-app"}\n');
  writeFileSync(join(pkgDir, 'package.json'), '{"name":"oxc-transform-react","main":"index.cjs"}\n');
  writeFileSync(
    join(pkgDir, 'index.cjs'),
    `module.exports = {
      transformSync(file, _source, opts) {
        const header = 'import { jsx as _jsx } from "react/jsx-runtime";\\n';
        const note = '// ' + opts.lang + ' dev=' + opts.jsx.development + '\\n';
        return {
          code: header + note + 'export const Ok = () => _jsx("p", {});\\n',
          map: { version: 3, file, sources: [file], names: [], mappings: 'AAAA' },
          errors: [],
        };
      },
    };\n`,
  );

  const plugin = viteOxcReact();
  plugin.configResolved({ root: clientApp, command: 'serve', mode: 'development' });
  plugin.buildStart();
  const res = plugin.transform('export const Ok = () => <p />;', 'src/Ok.tsx?t=99');
  assert.ok(res !== null);
  assert.match(res.code, /react\/jsx-runtime/);
  assert.match(res.code, /\/\/ tsx dev=true/);
  assert.deepEqual(res.map, { version: 3, file: 'src/Ok.tsx', sources: ['src/Ok.tsx'], names: [], mappings: 'AAAA' });
});

test('transforms all 29 React TSX fixtures with automatic JSX runtime, valid v3 sourcemaps, and 0 syntax errors', () => {
  assert.equal(fixtureItems.length, 29);
  const seenOptions: Readonly<Record<string, unknown>>[] = [];
  const binding = makeParityBinding(seenOptions);

  const results = transformOxcReactBatch(fixtureItems, {
    transformSync: binding,
    verifyOutput: true,
    validateSyntax: validateWithOxc,
  });

  assert.equal(results.length, 29);
  for (const [i, entry] of results.entries()) {
    assert.equal(entry.file, fixtureItems[i]?.file);
    assert.ok(entry.code.length > 0, `${entry.file}: emitted empty code`);
    assert.match(entry.code, /react\/jsx-runtime/, `${entry.file}: missing automatic JSX runtime import`);
    assert.ok(entry.map !== null, `${entry.file}: missing v3 source map`);
    assert.equal(entry.map.version, 3);
    assert.deepEqual(entry.map.sources, [entry.file]);
    assert.ok(entry.map.mappings.length > 0, `${entry.file}: empty sourcemap mappings`);
  }
  assert.deepEqual(seenOptions[0], {
    lang: 'tsx',
    sourcemap: true,
    jsx: { runtime: 'automatic', development: false },
    reactCompiler: true,
  });

  // `jsx: 'preserve'` keeps JSX tags intact and still passes `verifyOutput: true` under JSX parsing.
  const preserved = transformOxcReact(
    'src/Preserved.tsx',
    'export function Preserved({ label }: { label: string }) { return <section>{label}</section>; }\n',
    { transformSync: binding, jsx: 'preserve', verifyOutput: true, validateSyntax: validateWithOxc },
  );
  assert.match(preserved.code, /<section>\{label\}<\/section>/);
  assert.doesNotMatch(preserved.code, /: string/);
  assert.equal(preserved.map?.version, 3);
});

test('produces byte-for-byte deterministic output across repeated calls and shuffled batch orderings', () => {
  const binding = makeParityBinding();
  const sample = fixtureItems[0];
  assert.ok(sample !== undefined);

  const first = transformOxcReact(sample.file, sample.source, { transformSync: binding });
  const second = transformOxcReact(sample.file, sample.source, { transformSync: binding });
  assert.deepEqual(first, second);

  const forward = transformOxcReactBatch(fixtureItems, { transformSync: binding });
  const reversed = transformOxcReactBatch([...fixtureItems].toReversed(), { transformSync: binding });
  const interleaved = transformOxcReactBatch(
    [...fixtureItems.filter((_, i) => i % 2 === 1), ...fixtureItems.filter((_, i) => i % 2 === 0)],
    { transformSync: binding },
  );
  assert.deepEqual(reversed, forward);
  assert.deepEqual(interleaved, forward);
});

test('planted-bug: broken TSX syntax fails loudly and never silently passes', () => {
  const binding = makeParityBinding();
  const plantedBrokenTsx: readonly (readonly [label: string, file: string, source: string])[] = [
    ['unclosed JSX tag', 'src/UnclosedTag.tsx', 'export function Bad() { return <section><span>oops</section>; }\n'],
    ['missing expression', 'src/MissingExpr.tsx', 'export const Bad = () => { const x = ; return <p>{x}</p>; };\n'],
    ['malformed params', 'src/BadParams.tsx', 'export function Bad( { return <div />; }\n'],
    ['unterminated string', 'src/BadString.tsx', 'export function Bad() { return <button title="oops />; }\n'],
    ['broken generic', 'src/BadGeneric.tsx', 'export function Bad<T extends >(x: T) { return <p>{String(x)}</p>; }\n'],
  ];

  const plugin = viteOxcReact({ transformSync: binding, verifyOutput: true, validateSyntax: validateWithOxc });
  for (const [label, file, source] of plantedBrokenTsx) {
    assert.throws(
      () => transformOxcReact(file, source, { transformSync: binding }),
      (error: unknown) =>
        error instanceof OxcReactTransformError
        && error.code === 'OXC_SYNTAX_ERROR'
        && error.file === file
        && error.diagnostics.length > 0
        && error.message.includes(file),
      `transformOxcReact must fail loudly on planted syntax bug: ${label}`,
    );
    assert.throws(
      () => plugin.transform(source, `${file}?t=123`),
      (error: unknown) => error instanceof OxcReactTransformError && error.code === 'OXC_SYNTAX_ERROR' && error.file === file,
      `viteOxcReact.transform must fail loudly on planted syntax bug: ${label}`,
    );
  }
});

test('planted-bug: malformed native outputs, partial errors, and silently corrupt JS fail closed', () => {
  const validMap = { version: 3, sources: ['src/A.tsx'], names: [], mappings: 'AAAA' };

  // Non-empty errors alongside emitted code must NEVER pass.
  assert.throws(
    () => transformOxcReact('src/A.tsx', 'export const A = () => <p />;', {
      transformSync: () => ({ code: 'export const A = () => null;', map: validMap, errors: [{ message: 'Unexpected token', severity: 'Error' }] }),
    }),
    (error: unknown) => error instanceof OxcReactTransformError && error.code === 'OXC_SYNTAX_ERROR' && /\[Error\] Unexpected token/.test(error.message),
  );

  // `fatal: true` with empty errors must NEVER pass.
  assert.throws(
    () => transformOxcReact('src/A.tsx', 'export const A = () => <p />;', {
      transformSync: () => ({ fatal: true, code: 'export const A = () => null;', map: validMap, errors: [] }),
    }),
    (error: unknown) => error instanceof OxcReactTransformError && error.code === 'OXC_TRANSFORM_ERROR',
  );

  // Missing or malformed source map when `sourcemap: true` (default) must fail closed.
  assert.throws(
    () => transformOxcReact('src/A.tsx', 'export const A = () => <p />;', {
      transformSync: () => ({ code: 'export const A = 1;', errors: [] }),
    }),
    (error: unknown) => error instanceof OxcReactTransformError && error.code === 'OXC_INVALID_RESULT' && /no source map/.test(error.message),
  );
  assert.throws(
    () => transformOxcReact('src/A.tsx', 'export const A = () => <p />;', {
      transformSync: () => ({ code: 'export const A = 1;', map: '{not valid json', errors: [] }),
    }),
    (error: unknown) => error instanceof OxcReactTransformError && error.code === 'OXC_INVALID_RESULT' && /unparseable source map/.test(error.message),
  );
  assert.throws(
    () => transformOxcReact('src/A.tsx', 'export const A = () => <p />;', {
      transformSync: () => ({ code: 'export const A = 1;', map: { version: 2, sources: ['src/A.tsx'], mappings: '' }, errors: [] }),
    }),
    (error: unknown) => error instanceof OxcReactTransformError && error.code === 'OXC_INVALID_RESULT' && /unsupported version/.test(error.message),
  );

  // Planted silent-corrupt binding: returns `errors: []` but emits syntactically broken JS -> caught loudly by `verifyOutput: true`.
  assert.throws(
    () => transformOxcReact('src/A.tsx', 'export const A = () => <p />;', {
      transformSync: () => ({ code: 'export const A = (;', map: validMap, errors: [] }),
      verifyOutput: true,
      validateSyntax: validateWithOxc,
    }),
    (error: unknown) => error instanceof OxcReactTransformError
      && error.code === 'OXC_INVALID_RESULT'
      && /failed syntax verification/.test(error.message)
      && error.diagnostics.length > 0,
  );
});

test('viteOxcReact filters module ids, handles query suffixes, respects dev/prod modes, and integrates with compileReactFast', () => {
  assert.equal(stripQuery('src/App.tsx?t=123#top'), 'src/App.tsx');
  assert.equal(shouldTransformId('src/App.tsx'), true);
  assert.equal(shouldTransformId('src/Card.jsx?import'), true);
  assert.equal(shouldTransformId('src/styles.css'), false);
  assert.equal(shouldTransformId('src/utils.ts'), false);
  assert.equal(shouldTransformId('node_modules/ui/Button.tsx'), false);
  assert.equal(shouldTransformId('\0virtual:react-refresh.tsx'), false);
  assert.deepEqual(buildNativeOptions('src/App.js'), {
    lang: 'jsx',
    sourcemap: true,
    jsx: { runtime: 'automatic', development: false },
    reactCompiler: true,
  });

  const seen: Readonly<Record<string, unknown>>[] = [];
  const binding = makeParityBinding(seen);
  const plugin = viteOxcReact({ transformSync: binding, failFastOnStart: false });
  assert.equal(plugin.name, 'siso:oxc-react');
  assert.equal(plugin.enforce, 'pre');
  assert.equal(plugin.transform('.a { color: red; }', 'src/app.css'), null);
  assert.equal(plugin.transform('export const x = 1;', 'src/util.ts'), null);
  assert.equal(plugin.transform('export const B = () => <b />;', 'node_modules/pkg/B.tsx'), null);
  assert.equal(plugin.transform('export const V = () => <i />;', '\0virtual:v.tsx'), null);

  plugin.configResolved({ command: 'serve', mode: 'development' });
  const devResult = plugin.transform('export const A = () => <span>hi</span>;\n', 'src/A.tsx?t=42');
  assert.ok(devResult !== null);
  assert.match(devResult.code, /react\/jsx-dev-runtime/);
  assert.deepEqual(seen.at(-1)?.['jsx'], { runtime: 'automatic', development: true });

  plugin.configResolved({ command: 'build', mode: 'production' });
  const prodResult = plugin.transform('export const A = () => <span>hi</span>;\n', 'src/A.tsx');
  assert.ok(prodResult !== null);
  assert.match(prodResult.code, /react\/jsx-runtime/);
  assert.deepEqual(seen.at(-1)?.['jsx'], { runtime: 'automatic', development: false });

  // Explicit `jsx.development: false` overrides Vite dev mode detection.
  const locked = viteOxcReact({ transformSync: binding, jsx: { development: false } });
  locked.configResolved({ command: 'serve', mode: 'development' });
  locked.transform('export const A = () => <p />;\n', 'src/A.tsx');
  assert.deepEqual(seen.at(-1)?.['jsx'], { runtime: 'automatic', development: false });

  // `oxcReactCompiler()` plugs cleanly into `compileReactFast` as a fallback compiler.
  const fallback = oxcReactCompiler({ transformSync: binding, jsx: 'preserve', sourcemap: false });
  const compiled = compileReactFast(
    'src/Try.tsx',
    'export function Try() { try { return <p>ok</p>; } catch { return <p>err</p>; } }\n',
    {
      brc: () => assert.fail('brc should not be called for try/catch'),
      parse: () => null,
      fallbacks: [fallback],
    },
  );
  assert.equal(compiled.by, OXC_REACT_PACKAGE);
  assert.match(compiled.code, /<p>ok<\/p>/);
});
