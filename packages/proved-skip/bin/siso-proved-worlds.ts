// siso-proved-worlds <store> -- <command...>: runs the command in this folder in four cages: as it is, on another date with other random bytes, and
// with the elapsed time and then the date sped up. Its pass is admitted for a skip only when all four are green (worlds.core.ts).
// Exit: 0 admitted, 1 not (and why), 2 it cannot be asked here.
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { cageOf, certify } from '../index.ts';

const [store, dash, ...command] = process.argv.slice(2);
if (store === undefined || dash !== '--' || command.length === 0) {
  console.error('siso-proved-worlds <store> -- <command...>');
  process.exit(2);
}
const dir = resolve(store);
mkdirSync(dir, { recursive: true });
const run = cageOf(dir, process.cwd(), command);
if (run === null) { console.error('siso-proved-worlds: a cage needs Linux, gcc, bwrap and user namespaces; nothing is admitted'); process.exit(2); }
const { cacheable, why } = certify(dir, run);
console.error(cacheable ? 'proved-worlds: cacheable: green in all four worlds' : `proved-worlds: NOT cacheable:\n  ${why.join('\n  ')}`);
process.exitCode = cacheable ? 0 : 1;
