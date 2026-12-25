#!/usr/bin/env node
// Stands in for `lint-race` with oxlint in ox.test.ts: the same question on the same input, and a cold oxlint answers it. It looks at the
// tree before and after oxlint reads it, and asks again when something moved.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const { join } = require('node:path');

const [tool, config, roots, leftOut, root] = process.argv.slice(2), [node, script] = tool.split(',');
const look = () => fs.readdirSync(root, { recursive: true }).filter((f) => !f.startsWith('.git/')).map((f) => {
  const s = fs.lstatSync(join(root, f), { bigint: true, throwIfNoEntry: false });
  return s ? `${f} ${s.ctimeNs} ${s.ino}` : f;
}).join('\n');
const args = [script, '-c', config, '--format', 'json', ...leftOut.split(',').flatMap((i) => ['--ignore-pattern', i]), ...roots.split(',')];
const scan = () => new Promise((ok) => { execFile(node, args, { cwd: root, maxBuffer: 1 << 28 }, (_, out) => { ok(out); }); });

let turn = Promise.resolve();
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.startsWith('ask')) return;
  turn = turn.then(async () => {
    for (;;) {
      const before = look(), out = await scan();
      if (look() !== before) continue;
      const { diagnostics, number_of_files: n } = JSON.parse(out), mark = process.env.OX_FRESH || '0'.repeat(32);
      process.stdout.write(`0 1000 ${n} listed ${mark} ${n} ${JSON.stringify(diagnostics)}\n`);
      return;
    }
  });
});
