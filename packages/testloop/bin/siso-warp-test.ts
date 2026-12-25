#!/usr/bin/env node
// siso-warp-test: runs the test files that wait on a clock where waiting takes no time (../warpclock-runner.ts).
//   siso-warp-test.ts                     all that are named in ../warpclock-runner.json
//   siso-warp-test.ts FILE...             these of them
//   siso-warp-test.ts --require-warp ...  exit 2 where there is no such clock, instead of running in real time
//   siso-warp-test.ts --compare FILE...   both ways, declared or not: red when the two do not say the same
// Exit 0 green, 1 red, 2 usage or no clock.
import { parseArgs } from 'node:util';
import { warpTest } from '../warpclock-runner.ts';

const say = (s: string): void => { process.stdout.write(`${s}\n`); };
try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { compare: { type: 'boolean' }, 'require-warp': { type: 'boolean' } } });
  process.exitCode = warpTest(process.cwd(), positionals, { compare: values.compare === true, requireWarp: values['require-warp'] === true, say });
} catch (e) {
  say(`siso-warp-test: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 2;
}
