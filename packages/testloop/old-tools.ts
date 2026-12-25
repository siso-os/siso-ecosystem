// The test box agents use has its tools from an image, made from the same list CI installs from (.github/ci-tools.sh). After that list changes
// the image is older until somebody makes it again, and a test that needs the new tool is red there for no fault of the change.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** One line for a box whose tools are not those of this commit's list; null where they are, or where no image keeps a list. */
export function oldTools(root: string, kept = '/opt/siso-ci-tools/list'): string | null {
  const list = join(root, '.github', 'ci-tools.sh');
  if (!existsSync(kept) || !existsSync(list)) return null;
  const want = spawnSync('bash', [list, 'id'], { encoding: 'utf8' }).stdout.trim(), have = readFileSync(kept, 'utf8').trim();
  return want === have ? null : `this box has the tools of list ${have}, and this commit's .github/ci-tools.sh is ${want || 'unreadable'}: `
    + 'a red for a missing or older tool is not yours. `siso-ci-box bake` on the Mini makes the image again.';
}
