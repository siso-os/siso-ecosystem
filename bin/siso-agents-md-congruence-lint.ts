// siso-agents-md-congruence-lint: thin CLI door over packages/agent-kit/congruence-lint.api.ts.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { main } from '../packages/agent-kit/congruence-lint.api.ts';

export * from '../packages/agent-kit/congruence-lint.api.ts';

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
