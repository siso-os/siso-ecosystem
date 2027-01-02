#!/usr/bin/env node
// Stands in for `lint-race` with oxlint in ox.test.ts: the same question on the same input, and a cold oxlint answers it. It looks at the
// tree before and after oxlint reads it, and asks again when something moved.
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const { dirname, join } = require('node:path');
const { pathToFileURL } = require('node:url');

const [tool, config, roots, leftOut, root] = process.argv.slice(2), [node, script] = tool.split(',');
const look = () => fs.readdirSync(root, { recursive: true }).filter((f) => !f.startsWith('.git/') || f === '.git/info/exclude').map((f) => {
  const s = fs.lstatSync(join(root, f), { bigint: true, throwIfNoEntry: false });
  return s ? `${f} ${s.ctimeNs} ${s.ino}` : f;
}).join('\n');
const oxlintArgs = ['-c', config, '--format', 'json', ...leftOut.split(',').flatMap((i) => ['--ignore-pattern', i]), ...roots.split(',')];
const bindings = join(dirname(script), '../dist/bindings.js');
let worker = null, wbuf = '', wdone = null;
const ensureWorker = () => {
  if (worker) return worker;
  // Write the frame marker via writeSync(1, ...) so fd 1 stays blocking for native oxlint JSON writes > pipe buffer.
  const code = `import { writeSync } from "node:fs";\n` +
    `import { r as lint } from ${JSON.stringify(pathToFileURL(bindings).href)};\n` +
    'const n = () => null, a = async () => null;\n' +
    'process.on("message", async ({ cwd, args }) => {\n' +
    '  try { process.chdir(cwd); await lint(args, a, n, n, a, n, a); } catch {}\n  writeSync(1, "\\0\\n");\n});\n';
  worker = spawn(node, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  worker.stdout.setEncoding('utf8').on('data', (c) => {
    wbuf += c;
    const i = wbuf.indexOf('\0\n');
    if (i >= 0 && wdone) { const out = wbuf.slice(0, i); wbuf = wbuf.slice(i + 2); const f = wdone; wdone = null; f(out); }
  });
  return worker;
};
const useWarm = fs.existsSync(bindings);
const scan = () => useWarm
  ? new Promise((ok) => { wdone = ok; ensureWorker().send({ cwd: root, args: oxlintArgs }); })
  : new Promise((ok) => { execFile(node, [script, ...oxlintArgs], { cwd: root, maxBuffer: 1 << 28 }, (_, out) => { ok(out); }); });

let turn = Promise.resolve(), lastLook = '', lastOut = '';
const during = join(root, 'node_modules/.tool/during.json');
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.startsWith('ask')) return;
  turn = turn.then(async () => {
    for (;;) {
      const before = look(), hit = before === lastLook && !fs.existsSync(during);
      const out = hit ? lastOut : await scan();
      if (!hit) {
        if (look() !== before) continue;
        lastLook = before;
        lastOut = out;
      }
      const { diagnostics, number_of_files: n } = JSON.parse(out), mark = process.env.OX_FRESH || '0'.repeat(32);
      process.stdout.write(`0 1000 ${n} listed ${mark} ${n} ${JSON.stringify(diagnostics)}\n`);
      return;
    }
  });
});
rl.on('close', () => { void turn.then(() => { worker?.kill(); }); });
