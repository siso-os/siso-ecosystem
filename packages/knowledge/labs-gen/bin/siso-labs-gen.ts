// siso-labs-gen --repo <dir> [--out <dir>] [--today YYYY-MM-DD]
// Builds docs on demand from the tree: index.html (SVG DAG + the five cockpit sections), ARCHITECTURE.mmd, MODEL.json.
// Default --out is .out/docs (gitignored). Exit: 0 built, 1 built with architecture wall violations, 2 bad usage.
import { resolve } from 'node:path';
import { generate } from '../src/generate.ts';

const argv = process.argv.slice(2);
let repo = '.';
let out = '.out/docs';
let today = new Date().toISOString().slice(0, 10);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--repo') repo = argv[++i] ?? repo;
  else if (a === '--out') out = argv[++i] ?? out;
  else if (a === '--today') today = argv[++i] ?? today;
  else { process.stderr.write(`siso-labs-gen: unknown argument ${a}\n`); process.exit(2); }
}
if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) { process.stderr.write(`siso-labs-gen: --today must be YYYY-MM-DD\n`); process.exit(2); }
try {
  const r = generate({ repo, outDir: resolve(repo, out), today });
  const summary = `${r.model.scan.modules.length} modules, ${r.model.scan.files.length} files, ${r.model.walls} wall violation(s)`;
  process.stdout.write(`siso-labs-gen: wrote ${r.files.join(', ')} to ${out} (${summary})\n`);
  process.exit(r.model.walls ? 1 : 0);
} catch (e) {
  process.stderr.write(
    `siso-labs-gen: ${(e as Error).message}\nFix: write to .out/docs or a CI artifact folder.\nSee: packages/knowledge/labs-gen/src/generate.ts\n`,
  );
  process.exit(2);
}
