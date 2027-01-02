// Generate the installed CI entry points during npm prepare.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord, parseJson, writeFileWhole } from '../packages/contract/contract.api.ts';

const root = resolve(import.meta.dirname, '..');
const out = join(root, '.out', 'speed');
const DOOR_FILES: Readonly<Record<string, string>> = {
  healer: 'packages/lint/healer/index.ts',
  'live-types': 'packages/lint/live-types/index.ts',
  'strip-cache': 'packages/testloop/strip-cache.ts',
};
const doors = ['ci', 'engine', 'healer', 'live-types', 'truth', 'testloop', 'strip-cache', 'wiring-gate'].map(name => ({
  name,
  key: name === 'strip-cache' ? './testloop/strip-cache' : './' + name,
  file: DOOR_FILES[name] ?? `packages/${name}/index.ts`,
}));

async function generate(): Promise<void> {
  mkdirSync(out, { recursive: true });
  const emit = (name: string, source: string, mode = 0o644): void => {
    writeFileSync(join(out, name + '.mjs'), source, { mode });
  };
  emit('load', stripTypeScriptTypes(readFileSync(join(root, 'bin/speed-loader.ts'), 'utf8')));
  // node:test loads the reporter before processing --import.
  emit('reporter', "import { load } from './load.mjs';\nexport default (await load('packages/testloop/reporter.ts')).default;\n");
  for (const name of ['siso-bedrock-mcp', 'siso-check', 'siso-ci', 'siso-ci-bench', 'siso-heal', 'siso-test', 'siso-diff-mutants',
    'siso-proof-passport', 'siso-wiring-gate']) {
    const file = name === 'siso-wiring-gate' ? 'packages/wiring-gate/bin/wiring-gate.ts' : `bin/${name}.ts`;
    emit(name, `#!/usr/bin/env node\nimport { cli } from './load.mjs';\nawait cli('${file}');\n`, 0o755);
  }
  // Static re-exports would link the .ts files before the loader runs. Derive the
  // runtime names from each door so adding an export needs no second list.
  for (const { name, file } of doors) {
    const api: Readonly<Record<string, unknown>> = await import(pathToFileURL(join(root, file)).href);
    const names = Object.keys(api).join(', ');
    emit(name, `import { load } from './load.mjs';\nexport const { ${names} } = await load('${file}');\n`);
  }
}

// Source checkouts can load .ts directly, even before npm ci. Only the tarball
// needs a loader. npm also prepares Git dependencies in a disposable clone.
function setExports(source: boolean): void {
  const path = join(root, 'package.json');
  const pkg = parseJson(readFileSync(path, 'utf8'));
  if (!isRecord(pkg) || !isRecord(pkg['exports'])) throw new Error('missing package exports');
  for (const { name, key, file } of doors) {
    const types = './' + file, entry = './.out/speed/' + name + '.mjs';
    const prior = pkg['exports'][key];
    if (prior !== types && !(isRecord(prior) && prior['types'] === types && prior['default'] === entry)) {
      throw new Error('unexpected package export ' + key);
    }
    pkg['exports'][key] = source ? types : { types, default: entry };
  }
  writeFileWhole(path, JSON.stringify(pkg, null, 2) + '\n');
}

if (process.argv.includes('--source')) setExports(true);
else {
  await generate();
  const packing = ['pack', 'publish'].includes(process.env['npm_command'] ?? '');
  if ((packing && !process.env['npm_config_ignore_scripts']) || process.env['_PACOTE_NO_PREPARE_']) setExports(false);
}
