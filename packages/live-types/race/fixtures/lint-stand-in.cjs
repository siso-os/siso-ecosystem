#!/usr/bin/env node
// Stands in for `lint-race` (lint/main.rs) in lint.test.ts: the same questions on the same input, and a cold ast-grep answers each of them.
// It looks at the tree before and after ast-grep reads it, and asks again when something moved. Named `first` it gives its first answer for
// ever, which is the mistake the race is there to find.
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { basename, join } = require('node:path');

const [tool, config, roots, ignore, ...trees] = process.argv.slice(2), name = basename(__filename);
const CODE = /\.(?:(?:m|c)?[jt]sx?|x?html?)$/, SKIPPED = ['node_modules', '.git', '.out'];
const no = (why) => { throw new Error(why); };
const git = (root, ...a) => spawnSync('git', ['-C', root, ...a], { encoding: 'utf8' });

/** Every file under a folder, with the time it was last touched. A link leads to its file; one that leads nowhere is no file. */
function walk(root, folder, seen, out) {
  if (!fs.existsSync(join(root, folder))) return out;
  seen.push([folder, fs.statSync(join(root, folder), { bigint: true }).ctimeNs]);
  for (const f of fs.readdirSync(join(root, folder))) {
    if (SKIPPED.includes(f) || ignore.split(',').includes(f)) continue;
    const at = `${folder}/${f}`, s = fs.statSync(join(root, at), { bigint: true, throwIfNoEntry: false });
    if (!s) continue;
    if (s.isDirectory()) { walk(root, at, seen, out); continue; }
    seen.push([at, s.ctimeNs, s.size, s.ino]);
    out.push(at);
  }
  return out;
}

function look(root) {
  const seen = [], text = fs.readFileSync(join(root, config), 'utf8');
  for (const [, word] of text.matchAll(/^(\w+):/gm)) if (!['ruleDirs', 'languageGlobs'].includes(word)) no(`the config says ${word}`);
  for (const [, end] of text.matchAll(/"\*(\.\w+)"/g)) if (!CODE.test(end)) no(`the config names ${end}`);
  for (const r of roots.split(',')) {
    if (git(root, 'check-ignore', '-q', `${r}/.out/a.ts`).status !== 0) no(`git does not ignore ${r}/.out`);
    const held = git(root, 'ls-files', '--', `:(glob)${r}/**/node_modules/**`).stdout;
    if (held !== '') no(`git holds ${held.trim()}`);
  }
  for (const f of [tool, join(root, config)]) seen.push([f, fs.statSync(f, { bigint: true }).ctimeNs]);
  for (const [, dir] of text.matchAll(/^ {2}- (\w+)$/gm)) walk(root, dir, seen, []);
  const files = roots.split(',').flatMap((r) => walk(root, r, seen, [])).filter((f) => CODE.test(f));
  const full = files.filter((f) => {
    const bytes = fs.readFileSync(join(root, f));
    if (!Buffer.from(bytes.toString()).equals(bytes)) no(`${f} is no text`);
    return bytes.length > 0;
  });
  return { files: full, stamp: seen.map(String).join('\n') };
}

const lanes = trees.map((root) => ({ root, gone: false, tool: null, first: null, turn: Promise.resolve() }));
function scan(lane, files) {
  return new Promise((ok, fail) => {
    const p = lane.tool = spawn(tool, ['scan', '--config', config, '--json=stream', '--inspect', 'summary', '--', ...files], { cwd: lane.root });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', () => {
      if (Number(/scannedFileCount=(\d+)/.exec(err)?.[1]) !== files.length) { fail(new Error('ast-grep did not read them all')); return; }
      const wrong = out.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.severity === 'error').map((m) => m.file);
      ok([...new Set(wrong)].sort());
    });
  });
}
async function answer(lane) {
  if (name === 'first' && lane.first !== null) return lane.first;
  try {
    for (;;) {
      if (lane.gone) return '0 cannot it was dropped';
      const { files, stamp } = look(lane.root), wrong = files.length > 0 ? await scan(lane, files) : [];
      if (look(lane.root).stamp !== stamp) continue;
      return lane.first = `${files.length} ${wrong.length > 0 ? `found ${wrong.join(' ')}` : `clean ${'0'.repeat(32)} ${files.length}`}`;
    }
  } catch (e) {
    return `0 cannot ${e.message}`;
  }
}

require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const [what, n] = line.split(' '), lane = lanes[n];
  if (what === 'ask') {
    const from = performance.now();
    lane.turn = lane.turn.then(() => answer(lane)).then((said) => {
      process.stdout.write(`${n} ${Math.round((performance.now() - from) * 1000)} ${said}\n`);
    });
  }
  if (what === 'drop') { lane.gone = true; lane.tool?.kill('SIGKILL'); }
});
