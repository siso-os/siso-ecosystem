#!/usr/bin/env node
// The part of siso-ci that needs no installed package, published as `npx siso-ci`. bin/pack-public-clis.ts packs what these files
// import, so keep the list small. A verb that needs much is loaded when it is asked for, so `lane-gate` starts fast.
import { doctorCli } from './ci-fast-config.ts';
import { fastEnvMain } from './fast-env.ts';
import { initMain } from './init.ts';
import { laneGateMain } from './lane-gate.ts';
import { shardMain } from './shard-cli.ts';
import { digestMain } from './verify-digest.ts';

const out = (text: string): void => { process.stdout.write(text); };
const err = (text: string): void => { process.stderr.write(text); };
const cwd = process.cwd();
const VERBS: Readonly<Record<string, (args: readonly string[]) => number | Promise<number>>> = {
  init: args => initMain(args, cwd, null, out, err),
  'lane-gate': args => laneGateMain(args, cwd, process.env, out),
  digest: args => digestMain(args, cwd, out),
  'fast-env': args => fastEnvMain(args, cwd, process.env, out),
  shard: args => shardMain(args, out),
  doctor: args => doctorCli(args, cwd, out, err),
  run: async args => (await import('./packed-run.ts')).packedRunMain(args, cwd, process.env, out, err),
  reason: async args => (await import('./first-principles.ts')).reasonMain(args, cwd, process.env, out),
};

const [verb = '', ...args] = process.argv.slice(2);
const run = Object.hasOwn(VERBS, verb) ? VERBS[verb] : undefined;
if (run) {
  try { process.exitCode = await run(args); }
  catch (error) { err(`siso-ci ${verb}: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 2; }
} else {
  const help = ['--help', '-h'].includes(verb);
  (help ? out : err)(`usage: siso-ci <${Object.keys(VERBS).join('|')}> [args...]\n`);
  process.exitCode = help ? 0 : 2;
}
