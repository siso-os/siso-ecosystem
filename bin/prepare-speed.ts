// npm prepare runs outside node_modules. Only these small entry points need to be
// JavaScript on disk: the loader handles the package's TypeScript from there on.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const out = join(root, '.out', 'speed');
mkdirSync(out, { recursive: true });
const emit = (name: string, source: string, mode = 0o644): void => {
  writeFileSync(join(out, name + '.mjs'), source, { mode });
};
emit('load', stripTypeScriptTypes(readFileSync(join(root, 'bin/speed-loader.ts'), 'utf8')));
// node:test loads the reporter before processing --import.
emit('reporter', "import { load } from './load.mjs';\nexport default (await load('packages/testloop/reporter.ts')).default;\n");
for (const name of ['siso-check', 'siso-test', 'siso-diff-mutants', 'siso-proof-passport']) {
  emit(name, `#!/usr/bin/env node\nimport { cli } from './load.mjs';\nawait cli('bin/${name}.ts');\n`, 0o755);
}
// Static re-exports would link the .ts files before the loader runs. Derive the
// runtime names from each door so adding an export needs no second list.
for (const name of ['ci', 'engine', 'live-types', 'truth', 'testloop', 'strip-cache']) {
  const file = name === 'strip-cache' ? 'packages/testloop/strip-cache.ts' : `packages/${name}/index.ts`;
  const api: object = await import(pathToFileURL(join(root, file)).href);
  const names = Object.keys(api).join(', ');
  emit(name, `import { load } from './load.mjs';\nexport const { ${names} } = await load('${file}');\n`);
}
