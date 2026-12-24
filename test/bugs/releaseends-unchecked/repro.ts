// AUDIT-111-P06b repro: exits 1 while nothing shows that somebody TAKES the way out of a watched release. release-core proves that it ends within
// a bounded number of events if a show does not last for ever and a release is not left alone for ever (`tend`, promise release_ends). What
// runs the release must keep that second condition, and no core promises it. Exit 0 (XPASS) means one does: a promise named
// `way_out_is_taken`, proved, pinned and broken by a planted mistake. Then close the bug and name the test that keeps it closed.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = 'packages/formal';
const cores = readdirSync(dir).filter((d) => d.endsWith('-core')).map((d) => readFileSync(join(dir, d, 'src/main.rt'), 'utf8'));
const bounded = cores.some((c) => /^ *ensures release_ends /m.test(c)), taken = cores.some((c) => /^ *ensures way_out_is_taken /m.test(c));
const said = (ok: boolean): string => (ok ? 'proved' : 'checked by nothing');
process.stdout.write(`a watched release ends when it is not left alone: ${said(bounded)}; that it is not left alone: ${said(taken)}\n`);
process.exit(bounded && taken ? 0 : 1);
