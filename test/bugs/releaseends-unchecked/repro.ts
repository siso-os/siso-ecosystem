// AUDIT-111-P06b repro: exits 1 while no CI step proves live-promotion's releaseEnds through quint-verify-gate with
// --require-proof. Apalache refuses its fairness ("Handling fairness is not supported yet!") and TLC does not finish
// on the unbounded spec (planGen and hbAge grow), so the property is checked by nothing yet. Exit 0 (XPASS) means a
// real check landed: close the bug and name the test that keeps it closed.
import { readFileSync } from 'node:fs';

const wf = readFileSync('.github/workflows/verify.yml', 'utf8');
const proved = wf.split('\n').some((l) => !/^\s*#/.test(l) && /quint-verify-gate\.ts\b.*--temporal=releaseEnds\b.*--require-proof\b/.test(l));
process.stdout.write(proved ? 'releaseEnds is proved in CI\n' : 'releaseEnds is checked by nothing\n');
process.exit(proved ? 0 : 1);
