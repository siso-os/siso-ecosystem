// siso-proof-passport: compact (<4 KB) Ed25519-signed Proof Passport CLI (siso.proof-passport/1).
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { proofPassportMain } from '../packages/ci/index.ts';

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = proofPassportMain(process.argv.slice(2));
