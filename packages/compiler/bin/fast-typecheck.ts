#!/usr/bin/env node
// tsc --noEmit, several times sooner, with Microsoft's compiler behind it:
//   node packages/compiler/bin/fast-typecheck.ts [-p tsconfig.json] [--no-incremental] [--bloody <bloody-tsc>]
// What tsc-rs learnt is kept in .out/tsc-rs/ and makes the next run sooner. --no-incremental neither reads nor writes it.
import { parseArgs } from 'node:util';
import { bloodyTsc, fastTypecheck } from '../fast-typecheck.ts';

const { values: { project, incremental, bloody } } = parseArgs({
  allowNegative: true,
  options: { project: { type: 'string', short: 'p', default: 'tsconfig.json' }, incremental: { type: 'boolean', default: true }, bloody: { type: 'string' } },
});
const asked = { cwd: process.cwd(), project, incremental };
const { code, output, by, why } = await fastTypecheck(bloody === undefined ? asked : { ...asked, fast: bloodyTsc(bloody) });
process.stdout.write(output);
console.error(why === null ? `checked by ${by}` : `checked by ${by}, because of the fast one: ${why}`);
process.exitCode = code;
