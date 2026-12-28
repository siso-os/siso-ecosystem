// Load this package's TypeScript under node_modules without changing how other code loads.
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';

const root = new URL('../../', import.meta.url).href;
if (root.includes('/node_modules/')) {
  registerHooks({
    load(url, context, next) {
      if (!url.startsWith(root) || !url.endsWith('.ts') || url.slice(root.length).includes('/node_modules/')) {
        return next(url, context);
      }
      const source = stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'));
      return { source, format: 'module', shortCircuit: true };
    },
  });
}

export function load(path: string): Promise<unknown> {
  return import(new URL(path, root).href);
}

export function cli(path: string): Promise<unknown> {
  process.argv[1] = fileURLToPath(new URL(path, root));
  return load(path);
}
