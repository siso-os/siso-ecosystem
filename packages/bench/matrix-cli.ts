import { existsSync, mkdirSync, rmdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { generate } from './auto-gen.ts';
import { categoryIds } from './categories.ts';
import { coverage } from './coverage.ts';
import { appendSnapshot, atomic, comparable, context, json, readHistory } from './history.ts';
import type { Snapshot } from './history.ts';
import { measure } from './measure.ts';

function radar(report: ReturnType<typeof coverage>) {
  return { top5: report.top5, unmeasuredCategories: report.unmeasuredCategories };
}
function brief(report: ReturnType<typeof coverage>) {
  const counts = categoryIds.map(id => {
    const c = report.categories[id];
    return id + ' ' + c?.measured + '/' + c?.count;
  });
  const messages = report.top5.map((t, i) => {
    const line = (i + 1) + '. ' + t.message;
    return Buffer.byteLength(line) > 175 ? Buffer.from(line).subarray(0, 170).toString('utf8') + '...' : line;
  });
  const empty = 'No measured probes: ' + (report.unmeasuredCategories.join(', ') || 'none');
  return ['Measured/registered', ...counts, empty, 'Gap radar', ...messages].join('\n') + '\n';
}
export function main(argv: string[]) {
  const { values } = parseArgs({ args: argv, strict: true, options: {
    repo: { type: 'string', default: '.' }, mode: { type: 'string', default: 'coverage' }, history: { type: 'string' },
    fresh: { type: 'boolean' }, 'baseline-version': { type: 'string' }, 'out-dir': { type: 'string', default: '.' }, json: { type: 'boolean', default: false },
  } });
  const root = resolve(values.repo), out = resolve(values['out-dir']), mode = values.mode;
  const ledger = resolve(values.history ?? join(out, 'HISTORY.jsonl'));
  if (['scan', 'run', 'coverage', 'gaps', 'record'].includes(mode) === false) throw new Error('unknown mode');
  if (existsSync(root) === false) throw new Error('missing repo directory');
  if (mode === 'scan') {
    const manifest = generate(root);
    atomic(join(out, 'BENCH-AUTO-MANIFEST.json'), json(manifest));
    process.stdout.write(values.json ? json(manifest) : manifest.probes.length + ' registered probes across ' + categoryIds.length + ' categories\n');
    return 0;
  }
  const meta = context(root);
  if ((mode === 'coverage' || mode === 'gaps') && values.fresh === undefined) {
    const history = readHistory(ledger);
    const last = history.at(-1);
    if (last && comparable(last, meta) && last.sha === meta.sha && last.version === meta.version && last.checkout === meta.checkout) {
      const report = coverage(last, history.slice(0, -1), values['baseline-version']);
      process.stdout.write(values.json ? json(mode === 'gaps' ? radar(report) : report) : brief(report));
      return 0;
    }
  }
  const manifest = generate(root);
  const results = measure(root, manifest, meta.sha);
  const after = context(root);
  if (meta.sha === after.sha && meta.version === after.version && meta.checkout === after.checkout) {
    const snap: Snapshot = { schema: 'siso.bench-snapshot/2', ...meta, timestamp: new Date().toISOString(), results };
    const lock = ledger + '.lock';
    if (mode === 'record') {
      mkdirSync(dirname(ledger), { recursive: true });
      mkdirSync(lock);
    }
    try {
      const history = readHistory(ledger);
      const report = coverage(snap, history, values['baseline-version']);
      if (mode === 'record') {
        appendSnapshot(ledger, snap);
        atomic(join(out, 'BENCH-AUTO-MANIFEST.json'), json(manifest));
        atomic(join(out, 'BENCH-COVERAGE.json'), json(report));
      }
      const payload = mode === 'gaps' ? radar(report) : mode === 'run' ? snap : report;
      process.stdout.write(values.json ? json(payload) : brief(report));
      const red = Object.values(report.categories).some(c => c.regressions.length > 0);
      return red && (mode === 'run' || mode === 'record') ? 1 : 0;
    } finally {
      if (mode === 'record') rmdirSync(lock);
    }
  }
  throw new Error('repository provenance changed during measurement');
}

export function cli() {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write('matrix: ' + (e instanceof Error ? e.message : 'operation failed') + '\n');
    process.exitCode = 2;
  }
}
if (import.meta.main) cli();
