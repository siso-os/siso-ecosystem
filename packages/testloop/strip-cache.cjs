// SPDX-License-Identifier: MIT
// A TypeScript file's types are taken off once per machine, not once in every process that loads it. Node 22 strips each .ts
// file again in every process: its compile cache keeps only what comes after (Node 24's keeps the stripped text too).
// 22 Dec 2026, one test's 27 files: 300 ms of CPU to load, 23 ms from here.
//
// exec.ts preloads it into every test process on Node 22. Any other repository: NODE_COMPILE_CACHE=<a folder that outlives the
// job> NODE_OPTIONS='--require="<this file>"'. The text is kept beside Node's own cache under Node's version and the source's
// hash, so a changed file or a new Node is a miss, never a stale hit. No NODE_COMPILE_CACHE, no cache. A file Node cannot
// strip (an enum) goes to Node, which says why. CommonJS, because a preload in TypeScript would itself be stripped every time.
'use strict';
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { registerHooks, stripTypeScriptTypes } = require('node:module');
const { join } = require('node:path');
const { fileURLToPath } = require('node:url');

/** The source with its types blanked, as Node strips it, without its warning that this function is experimental. */
function strip(source) {
  const warn = process.emitWarning;
  process.emitWarning = () => {};
  try { return stripTypeScriptTypes(source); } finally { process.emitWarning = warn; }
}

let unwritable = null; // why the folder could not be written: a full or read-only disk costs each process its strips, nothing else

/** strip(source), read from `dir` when it is there and whole (its length stands on its first line), else written there. */
function stripped(source, dir) {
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

const cache = process.env.NODE_COMPILE_CACHE;
if (cache && registerHooks && process.features.typescript === 'strip') {
  const dir = join(cache, `stripped-${process.version}`);
  registerHooks({
    load(url, context, nextLoad) {
      if (context.format !== 'module-typescript' || !url.startsWith('file:') || url.includes('/node_modules/')) return nextLoad(url, context);
      try {
        // Node names the file on the stripped text's last line, so a stack trace reads as it always did.
        return { format: 'module', shortCircuit: true, source: `${stripped(readFileSync(fileURLToPath(url), 'utf8'), dir)}\n\n//# sourceURL=${url}` };
      } catch { return nextLoad(url, context); } // Node's own strip, and its own words when that fails too
    },
  });
}
