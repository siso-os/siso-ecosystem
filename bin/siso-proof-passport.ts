// siso-proof-passport: compact (<4 KB) Ed25519-signed Proof Passport CLI (siso.proof-passport/1).
import { proofPassportMain } from '../packages/ci/index.ts';

if (import.meta.main) process.exitCode = proofPassportMain(process.argv.slice(2));
