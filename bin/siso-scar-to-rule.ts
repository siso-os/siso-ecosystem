// siso-scar-to-rule: thin CLI door over packages/scar-promote/compound/scar-to-rule.api.ts.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { main } from '../packages/scar-promote/compound/scar-to-rule.api.ts';

export * from '../packages/scar-promote/compound/scar-to-rule.api.ts';

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
