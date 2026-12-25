#!/usr/bin/env node
// tsc --noEmit, several times sooner, with Microsoft's compiler behind it:
//   node packages/compiler/bin/fast-typecheck.ts [-p tsconfig.json] [--bloody <bloody-tsc>]
import { parseArgs } from 'node:util';
import { bloodyTsc, fastTypecheck } from '../fast-typecheck.ts';

const { values: { project, bloody } } = parseArgs({
  options: { project: { type: 'string', short: 'p', default: 'tsconfig.json' }, bloody: { type: 'string' } },
});
const asked = { cwd: process.cwd(), project };
const { code, output, by, why } = await fastTypecheck(bloody === undefined ? asked : { ...asked, fast: bloodyTsc(bloody) });
process.stdout.write(output);
console.error(why === null ? `checked by ${by}` : `checked by ${by}, because of the fast one: ${why}`);
process.exitCode = code;
