#!/usr/bin/env node
// siso-one-pass: the pin of the one-pass binary (packages/engine/index.ts).
//   siso-one-pass.ts why                       would it be used here, and if not, why not
//   siso-one-pass.ts fetch                     get the binary for this machine now and keep it in this kit (part of installing one)
//   siso-one-pass.ts pin <release> <dir>       write pin.json for the onepass-<machine> files in <dir>
//   siso-one-pass.ts twins                     today's tools changed and were compared again: move only their fingerprint
//   siso-one-pass.ts ready <machine>           before a build: put that machine's own files and version.blood in place
//   siso-one-pass.ts same <file> <machine>     is <file> the pinned binary? A pin whose source has moved on has nothing to compare
// Exit: 0 yes, 1 no, 2 bad usage.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { steps } from './siso-check.ts';
import { fetchOnePass, makePin, onePass, PIN_FILE, readPin, ready, sameAsPinned, twinsHash } from '../packages/engine/index.ts';

const [verb, a, b] = process.argv.slice(2), repo = process.cwd();
const say = (ok: boolean, line: string): void => { process.stdout.write(`${line}\n`); process.exitCode = ok ? 0 : 1; };
const save = (pin: unknown): void => { writeFileSync(join(repo, PIN_FILE), `${JSON.stringify(pin, null, 2)}\n`); };
if (verb === 'why') {
  const got = await onePass(repo, steps(repo));
  say('bin' in got, 'bin' in got ? `used: ${got.bin}` : `not used: ${got.why}`);
} else if (verb === 'fetch') {
  const got = await fetchOnePass(repo);
  say('bin' in got, 'bin' in got ? `the engine is here: ${got.bin}` : `no engine on this machine: ${got.why}`);
} else if (verb === 'pin' && a && b) {
  save(makePin(repo, a, b, steps(repo)));
  say(true, `wrote ${PIN_FILE}`);
} else if (verb === 'twins') {
  const pin = readPin(repo);
  if (pin) save({ ...pin, twins: twinsHash(repo, steps(repo)) });
  say(pin !== null, pin ? `moved the twins in ${PIN_FILE}` : `${PIN_FILE} is not a pin`);
} else if (verb === 'ready' && a) {
  say(true, ready(repo, a));
} else if (verb === 'same' && a && b) {
  const r = sameAsPinned(repo, readFileSync(a), b);
  say(r.ok, r.line);
} else {
  process.stderr.write('usage: siso-one-pass.ts why | fetch | pin <release> <dir> | twins | ready <machine> | same <file> <machine>\n');
  process.exitCode = 2;
}
