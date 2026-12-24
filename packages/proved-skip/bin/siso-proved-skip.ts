#!/usr/bin/env node
// siso-proved-skip <store> -- <command...>: runs the command, always, and says on stderr whether the proved skip would have skipped it.
// The proved Rattle program (core/) is the one that says skip. The exit code is the command's own; a wrong skip is a red command, so it is
// red here too, and is named. Where the proved program and its plain-code twin differ, a green command is red as well. Off unless you call it.
import { resolve } from 'node:path';
import { recorderIn, shadow } from '../index.ts';

const [store, dash, ...command] = process.argv.slice(2);
if (store === undefined || dash !== '--' || command.length === 0) { console.error('siso-proved-skip <store> -- <command...>'); process.exit(2); }
const dir = resolve(store), recorder = recorderIn(dir);
if (recorder === null) { console.error('siso-proved-skip: the recorder needs Linux and gcc'); process.exit(2); }
const said = shadow(dir, recorder, command, process.env);
const first = (xs: readonly string[]): string => xs.slice(0, 3).join('; ') + (xs.length > 3 ? ` and ${String(xs.length - 3)} more` : '');
const would = said.would === 'skip' ? 'would skip' : `would run (${first(said.why)})`;
const kept = said.lost.length === 0 ? 'this pass is kept' : `not kept (${first(said.lost)})`;
console.error(`proved-skip: ${said.wrong ? 'WRONG SKIP: it would have skipped this red run' : would}; ${kept}`);
if (said.apart) console.error('proved-skip: THE PROVED PROGRAM AND THE PLAIN CODE DIFFER: one of the two is broken');
process.exitCode = said.exit === 0 && said.apart ? 1 : said.exit;
