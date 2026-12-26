#!/usr/bin/env node
// siso-scaffold-slice <name> [--repo DIR] [--dir packages] [--rubric]: stamps a vertical slice that passes every wall on
// day one.
//   <dir>/<name>/<name>.api.ts    the door: the only file other slices may import
//   <dir>/<name>/<name>.core.ts   pure logic: input in, value out; no clock, randomness or I/O (ast-grep bans them here)
//   <dir>/<name>/<name>.test.ts   node:test through the door
//   <dir>/<name>/RUBRIC.md        with --rubric: the slice's done-list, each line a command that must exit 0
// Refuses an existing slice and a name that is not kebab-case. Exit: 0 stamped, 1 refused, 2 bad usage.
import { existsSync, mkdirSync, writeFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

const camel = (name: string): string => name.replace(/-([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
const pascal = (name: string): string => camel(name).replace(/^./, (c) => c.toUpperCase());

export function sliceFiles(name: string): Record<string, string> {
  const fn = `plan${pascal(name)}`;
  const type = `${pascal(name)}Plan`;
  return {
    [`${name}.core.ts`]: `// ${name} core: pure. Time and randomness arrive as arguments; nothing here reads a clock, a disk or a network.
import type { Parsed } from '../contract/index.ts';
import { err, ok } from '../contract/index.ts';

export interface ${type} {
  readonly items: readonly string[];
  readonly count: number;
}

export function ${fn}(input: readonly unknown[]): Parsed<${type}> {
  const items: string[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string' || raw.trim() === '') return err(\`${name}: expected non-empty strings, got \${JSON.stringify(raw)}\`);
    items.push(raw.trim());
  }
  return ok({ items, count: items.length });
}
`,
    [`${name}.api.ts`]: `// The ${name} door: other slices import from here, never from ${name}.core.ts.
export { ${fn} } from './${name}.core.ts';
export type { ${type} } from './${name}.core.ts';
`,
    [`${name}.test.ts`]: `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ${fn} } from './${name}.api.ts';

test('${name}: accepts non-empty strings, trimmed', () => {
  assert.deepEqual(${fn}([' a ', 'b']), { ok: true, value: { items: ['a', 'b'], count: 2 } });
});

test('${name}: refuses anything else with a message naming the value', () => {
  const r = ${fn}(['a', 7]);
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.error, /expected non-empty strings, got 7/);
});
`,
    'no-app.txt': 'Nothing here runs inside an app yet: an app.ts beside this line would.\n',
  };
}

/** The done-list for one slice: every line is a check a reviewer (or an agent) runs, never a judgement call. */
export function rubricFile(name: string, dir: string): string {
  const at = `${dir}/${name}`;
  return `# ${name}: done means every line below exits 0

- [ ] Door only: other slices import \`${at}/${name}.api.ts\`, never the core (\`npm run gates\`, slice-layout).
- [ ] Pure core: \`${name}.core.ts\` reads no clock, randomness, disk or network (\`npm run sg\`).
- [ ] Untrusted input is parsed into a branded type at the door; a bad value is refused with a message naming it (\`node --test ${at}/${name}.test.ts\`).
- [ ] Every behaviour has a test that fails when the behaviour is removed: the feature has a row in \`feature-map.json\` with a planted mutant (\`npm run prove\`).
- [ ] No skip, todo, \`.only\`, retry or fixed sleep in its tests (\`npm test\`).
- [ ] Money in integer minor units; permissions as capabilities, never role names (\`npm run gates\`).
- [ ] The slice's walls are green on its own files (\`npm run check:fast ${at}/*.ts\`).
- [ ] An agent can work in it from one page (\`npm run ctx ${at}\` prints its doors, features and test command).
`;
}

export function scaffold(repo: string, dir: string, name: string, opts: { readonly rubric?: boolean } = {}): { ok: true; files: string[] } | { ok: false; error: string } {
  if (!NAME.test(name)) return { ok: false, error: `"${name}" is not kebab-case (a-z, 0-9, single dashes)` };
  const root = join(repo, dir, name);
  if (existsSync(root)) return { ok: false, error: `${relative(repo, root)} already exists` };
  mkdirSync(root, { recursive: true });
  const files: string[] = [];
  const stamp = { ...sliceFiles(name), ...(opts.rubric === true ? { 'RUBRIC.md': rubricFile(name, dir) } : {}) };
  for (const [file, body] of Object.entries(stamp)) {
    writeFileSync(join(root, file), body, { flag: 'wx' });
    files.push(relative(repo, join(root, file)));
  }
  return { ok: true, files };
}

function main(argv: string[]): number {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { repo: { type: 'string' }, dir: { type: 'string' }, rubric: { type: 'boolean' } } });
  } catch (e) {
    process.stderr.write(`siso-scaffold-slice: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const name = parsed.positionals[0];
  if (!name || parsed.positionals.length > 1) { process.stderr.write('usage: siso-scaffold-slice.ts <name> [--repo DIR] [--dir packages] [--rubric]\n'); return 2; }
  const repo = resolve(parsed.values.repo ?? '.');
  const dir = parsed.values.dir ?? 'packages';
  const r = scaffold(repo, dir, name, { rubric: parsed.values.rubric === true });
  if (!r.ok) { process.stderr.write(`siso-scaffold-slice: ${r.error}\n`); return 1; }
  process.stdout.write(`${r.files.map((f) => `created ${f}`).join('\n')}\nnext: node --test ${dir}/${name}/${name}.test.ts && node bin/siso-check.ts --fast ${r.files.filter((f) => f.endsWith('.ts')).join(' ')}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
