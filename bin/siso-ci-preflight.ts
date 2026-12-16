// siso-ci-preflight: thin CLI door over packages/ci/preflight.api.ts.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { main } from '../packages/ci/preflight.api.ts';

export * from '../packages/ci/preflight.api.ts';

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
