#!/usr/bin/env node
// tsc --noEmit, several times sooner, with Microsoft's compiler behind it: node packages/compiler/bin/fast-typecheck.ts [-p tsconfig.json]
import { parseArgs } from 'node:util';
import { fastTypecheck } from '../fast-typecheck.ts';

const { values: { project } } = parseArgs({ options: { project: { type: 'string', short: 'p', default: 'tsconfig.json' } } });
const { code, output, by, why } = await fastTypecheck({ cwd: process.cwd(), project });
process.stdout.write(output);
console.error(why === null ? `checked by ${by}` : `checked by ${by}, because of the fast one: ${why}`);
process.exitCode = code;
