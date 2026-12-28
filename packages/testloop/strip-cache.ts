// SPDX-License-Identifier: MIT
// A TypeScript file's types are taken off once per machine, not once in every process that loads it. Node 22 strips each .ts
// file again in every process: its compile cache keeps only what comes after (Node 24's keeps the stripped text too).
// 22 Dec 2026, one test's 27 files: 300 ms of CPU to load, 23 ms from here.
//
// exec.ts hands this file, already stripped, to every test process on Node 22 (NODE_OPTIONS --import=data:...): loaded as a
// .ts file it would itself be stripped every time. Any other repository: `node <this file>` prints that flag, to use with a
// NODE_COMPILE_CACHE folder that outlives the job. The text is kept beside Node's own cache under Node's version and the
// source's hash, so a changed file or a new Node is a miss, never a stale hit. No NODE_COMPILE_CACHE, no cache. A file Node
// cannot strip (an enum) goes to Node, which says why.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The source with its types blanked, as Node strips it, without its warning that this function is experimental. */
function strip(source: string): string {
  const warn: unknown = Reflect.get(process, 'emitWarning');
  Reflect.set(process, 'emitWarning', () => {});
  try { return stripTypeScriptTypes(source); } finally { Reflect.set(process, 'emitWarning', warn); }
}

/** The flag that loads this file into a node process, without its comments. */
export function stripOnceFlag(self: string = import.meta.filename): string {
  const code = strip(readFileSync(self, 'utf8')).replace(/^\s*(?:\/\/|\/\*\*).*\n/gm, '');
  return `--import=data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
}

let unwritable: unknown = null; // a full or read-only disk costs each process its strips, nothing else

/** strip(source), read from `dir` when it is there and whole (its length stands on its first line), else written there. */
function stripped(source: string, dir: string): string {
  const kept = join(dir, createHash('sha256').update(source).digest('hex'));
  if (existsSync(kept)) {
    const text = readFileSync(kept, 'utf8');
    const line = text.indexOf('\n');
    const code = text.slice(line + 1);
    if (Number(text.slice(0, line)) === code.length) return code;
  }
  const code = strip(source);
  if (unwritable === null) {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${kept}.${process.pid}`, `${code.length}\n${code}`);
      renameSync(`${kept}.${process.pid}`, kept);
    } catch (error) { unwritable = error; }
  }
  return code;
}

const cache = process.env['NODE_COMPILE_CACHE'];
if (import.meta.url.startsWith('data:') && cache && process.features.typescript === 'strip') {
  const dir = join(cache, `stripped-${process.version}`);
  registerHooks({
    load(url, context, nextLoad) {
      // An address with a query is not simply its file: mock.module gives a replaced module one, and Node answers it.
      if (context.format !== 'module-typescript' || !url.startsWith('file:') || /[?]|\/node_modules\//.test(url)) return nextLoad(url, context);
      try {
        // Node names the file on the stripped text's last line, so a stack trace reads as it always did.
        const source = `${stripped(readFileSync(fileURLToPath(url), 'utf8'), dir)}\n\n//# sourceURL=${url}`;
        return { format: 'module', shortCircuit: true, source };
      } catch { return nextLoad(url, context); } // Node's own strip, and its own words when that fails too
    },
  });
} else if (import.meta.url.startsWith('file:') && existsSync(process.argv[1] ?? '') // with `node -e`, the first argument is no file
  && import.meta.url === pathToFileURL(realpathSync(process.argv[1] ?? '')).href) process.stdout.write(`${stripOnceFlag(import.meta.filename)}\n`);
