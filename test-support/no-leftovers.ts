// no-leftovers: fails if any temp dir this kit's tests create (prefix siso-bedrock-) is still in the OS temp dir.
// Run after the suite (npm run leftovers). Exit: 0 clean, 1 leftovers found (listed), never touches anything it did not name.
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { TMP_PREFIX } from './support.ts';

const left = readdirSync(tmpdir()).filter((n) => n.startsWith(TMP_PREFIX));
if (left.length) {
  process.stderr.write(`no-leftovers: ${left.length} temp dir(s) left in ${tmpdir()}: ${left.slice(0, 5).join(', ')}\nFix: a test made a dir without makeTmp(t); route it through makeTmp so t.after removes it.\nSee: test-support/support.ts\n`);
  process.exit(1);
}
process.stdout.write(`no-leftovers: ok, no ${TMP_PREFIX}* dirs in ${tmpdir()}\n`);
