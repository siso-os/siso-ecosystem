// The real oxlint, with another tree under it for as long as it reads. ox.ts copies this into the tree as a tool of its own: `real` beside its
// package.json names oxlint's script, and `during.json` says what stands there meanwhile. It is used once, and then taken away.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = join(import.meta.dirname, '..'), plan = join(home, 'during.json'), was = [];
if (process.argv.includes('--format') && existsSync(plan)) {
  renameSync(plan, join(home, 'used.json'));
  for (const [f, text] of Object.entries(JSON.parse(readFileSync(join(home, 'used.json'), 'utf8')))) {
    was.push([f, existsSync(f) ? readFileSync(f, 'utf8') : null]);
    text === null ? unlinkSync(f) : writeFileSync(f, text);
  }
}
const r = spawnSync(process.execPath, [readFileSync(join(home, 'real'), 'utf8'), ...process.argv.slice(2)], { stdio: 'inherit' });
for (const [f, text] of was) text === null ? unlinkSync(f) : writeFileSync(f, text);
process.exitCode = r.status ?? 1;
