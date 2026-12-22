#!/usr/bin/env node
// siso-ctx <slice> [--repo DIR]: the least an agent must read before working in a slice, in one compact page.
// Prints the slice's public doors (index.ts and *.api.ts), the signature of every name they export (types and
// interfaces in full, functions and constants up to their body), its JSON schemas, its features from feature-map.json
// and the exact test command. A slice is a path (`packages/contract`) or a package name (`contract`).
// Exit: 0 printed, 2 unknown slice or bad usage.
import { existsSync, readdirSync, readFileSync, statSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import { parseJson } from '../packages/contract/contract.api.ts';
import { lexJs } from '../packages/scan/index.ts';

const DOOR = /^(?:index|.+\.api)\.ts$/;
const MAX_TYPE_LINES = 16;

export function resolveSlice(repo: string, slice: string): string | null {
  for (const p of [slice, join('packages', slice)]) {
    const abs = resolve(repo, p);
    if (existsSync(abs) && statSync(abs).isDirectory()) return relative(repo, abs).split(sep).join('/');
  }
  return null;
}

const posix = (p: string): string => p.split(sep).join('/');

/** Names a door exports, with the file each one comes from (`export { a, type B } from './x.ts'` or a local export). */
export function doorExports(doorAbs: string): { name: string; from: string }[] {
  const raw = readFileSync(doorAbs, 'utf8');
  const code = lexJs(raw).code;
  const out: { name: string; from: string }[] = [];
  for (const m of code.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]*)['"]/g)) {
    // The lexer blanks string contents in place, so the module path is read from the raw text at the same offset.
    const end = m.index + m[0].length - 1;
    const from = resolve(dirname(doorAbs), raw.slice(end - (m[2] ?? '').length, end));
    for (const part of (m[1] ?? '').split(',')) {
      const name = part.replace(/^\s*type\s+/, '').split(/\s+as\s+/).pop()?.trim() ?? '';
      if (name) out.push({ name, from });
    }
  }
  for (const m of code.matchAll(/export\s+(?:async\s+)?(?:function|const|let|class|type|interface)\s+([A-Za-z_$][\w$]*)/g)) out.push({ name: m[1] ?? '', from: doorAbs });
  return out;
}

/** The declaration of `name` in `file`: types, interfaces and plain constants in full (capped), functions and
 * arrow constants up to their body. Read with the TypeScript parser, so generics and object types never cut a line. */
export function signature(file: string, name: string): string | null {
  if (!existsSync(file)) return null;
  const text = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2023, true);
  const cut = (from: number, to: number, tail = ''): string => {
    const lines = text.slice(from, to).trimEnd().split('\n');
    const body = lines.length > MAX_TYPE_LINES ? [...lines.slice(0, MAX_TYPE_LINES), `  ... (${lines.length - MAX_TYPE_LINES} more lines)`] : lines;
    return `${body.join('\n')}${tail}`;
  };
  for (const st of sf.statements) {
    const exported = ts.canHaveModifiers(st) && (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!exported) continue;
    const start = st.getStart(sf);
    if (ts.isFunctionDeclaration(st) && st.name?.text === name) return cut(start, st.body ? st.body.getStart(sf) : st.end);
    if ((ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && st.name?.text === name) return cut(start, st.end);
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || d.name.text !== name) continue;
        const init = d.initializer;
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) return cut(start, init.body.getStart(sf), ' ...');
        return cut(start, st.end);
      }
    }
  }
  return null;
}

function filesUnder(dir: string, pick: (name: string) => boolean): string[] {
  const out: string[] = [];
  const visit = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'fixtures' || e.name.startsWith('.')) continue;
      const abs = join(d, e.name);
      if (e.isDirectory()) visit(abs);
      else if (pick(e.name)) out.push(abs);
    }
  };
  visit(dir);
  return out.toSorted();
}

export function context(repo: string, slice: string): string {
  const abs = join(repo, slice);
  const lines: string[] = [`# ${slice}`];
  const agents = join(abs, 'AGENTS.md');
  if (existsSync(agents)) lines.push(`read first: ${slice}/AGENTS.md`);
  const doors = readdirSync(abs).filter((n) => DOOR.test(n)).toSorted();
  if (!doors.length) lines.push('doors: none (no index.ts or *.api.ts): nothing here is public; import nothing from it');
  for (const d of doors) {
    lines.push('', `## door ${slice}/${d}`);
    for (const { name, from } of doorExports(join(abs, d))) {
      const sig = signature(from.endsWith('.ts') ? from : `${from}.ts`, name);
      lines.push(sig ?? `${name}  (from ${posix(relative(repo, from))})`);
    }
  }
  const schemas = filesUnder(abs, (n) => n.endsWith('.schema.json'));
  if (schemas.length) lines.push('', `schemas: ${schemas.map((s) => posix(relative(repo, s))).join(', ')}`);
  const fmPath = join(repo, 'feature-map.json');
  if (existsSync(fmPath)) {
    const fm = parseJson(readFileSync(fmPath, 'utf8'));
    const features = typeof fm === 'object' && fm !== null && Array.isArray((fm as { features?: unknown }).features) ? (fm as { features: unknown[] }).features : [];
    const mine = features.filter((f): f is { id: string; verifier: string; paths: string[] } => typeof f === 'object' && f !== null
      && Array.isArray((f as { paths?: unknown }).paths) && (f as { paths: unknown[] }).paths.some((p) => typeof p === 'string' && p.startsWith(`${slice}/`)));
    if (mine.length) lines.push('', 'features (proof: .siso/receipts/features/<id>.json):', ...mine.map((f) => `  ${f.id}: ${f.verifier}`));
  }
  const tests = filesUnder(abs, (n) => n.endsWith('.test.ts'));
  lines.push('', tests.length ? `test: node --test "${slice}/**/*.test.ts"   (${tests.length} file${tests.length === 1 ? '' : 's'})` : 'test: none (add <name>.test.ts beside the code)');
  lines.push(`check: node bin/siso-check.ts --fast <changed files>`);
  return `${lines.join('\n')}\n`;
}

function main(argv: string[]): number {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { repo: { type: 'string' } } });
  } catch (e) {
    process.stderr.write(`siso-ctx: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const repo = resolve(parsed.values.repo ?? '.');
  const want = parsed.positionals[0];
  if (!want) { process.stderr.write('usage: siso-ctx.ts <slice> [--repo DIR]   e.g. siso-ctx.ts contract\n'); return 2; }
  const slice = resolveSlice(repo, want);
  if (!slice) {
    const known = existsSync(join(repo, 'packages')) ? readdirSync(join(repo, 'packages')).toSorted().join(', ') : '';
    process.stderr.write(`siso-ctx: no slice "${want}"; packages: ${known}\n`);
    return 2;
  }
  process.stdout.write(context(repo, slice));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
