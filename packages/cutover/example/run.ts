// The rehearsal on real programs: node packages/cutover/example/run.ts [step...]
// Without steps it breaks the four that matter most: the first start, the stop of old work, the turn of visitors, the last stop.
import { rehearse } from '../index.ts';
import { realSite } from './site.ts';

const asked = process.argv.slice(2).map(Number);
const report = await rehearse({ world: realSite, gapMs: 1_000, steps: asked.length > 0 ? asked : [3, 5, 6, 10] });
for (const { run, ok, wrong, longestGapMs } of report.rows)
  process.stdout.write(`${ok ? 'whole ' : 'BROKEN'}  ${run}: longest wait ${Math.round(longestGapMs)} ms ${wrong.join('; ')}\n`);
process.exitCode = report.ok ? 0 : 1;
