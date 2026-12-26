// judge-live: what the memory of a fresh build must do. Every answer it gives is held against the same program working from zero.
//   ONEPASS_BIN=<onepass> node --test packages/engine/judge-live.test.ts        (more rounds: JUDGE_ROUNDS, other ones: JUDGE_SEED)
// First the changes a memory could miss, one by one, on a copy of this repo; then random work and random changes for recall and keep.
// The workflow that makes the binaries runs this on each kind of machine. With no build to judge, it asks whether
// the judge itself objects to a memory that says something old, and to one that never answers.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { eyesOn, type Eyes } from './live.api.ts';

const HERE = import.meta.dirname, SECRETS = `--secrets=${join(HERE, 'gitleaks.toml')}`;
type Say = (line: string) => void;
interface Said { readonly code: number | null; readonly out: string; readonly err: string }
interface Server {
  readonly ask: (args: readonly string[], input?: string, more?: NodeJS.ProcessEnv) => Said; readonly stop: () => void; readonly kill: () => Promise<void>;
  readonly signal: (s: NodeJS.Signals) => void;
}

/** A server in a folder of its own. The folder is short: the path of a socket may have about a hundred letters. */
async function serve(bin: string, dir: string): Promise<Server> {
  const env = { ...process.env, SISO_LIVE_DIR: dir }, child: ChildProcess = spawn(bin, ['live', 'serve'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  const gone = new Promise<void>((done) => { child.once('exit', () => { done(); }); });
  await Promise.race([gone, new Promise<void>((done) => { child.stderr?.once('data', () => { done(); }); })]);
  const ask = (args: readonly string[], input = '', more: NodeJS.ProcessEnv = {}): Said => {
    const r = spawnSync(bin, ['live', ...args], { env: { ...env, ...more }, input, encoding: 'utf8', timeout: 60_000, maxBuffer: 1 << 28 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { ask, stop: () => { ask(['stop']); }, kill: async () => { child.kill('SIGKILL'); await gone; }, signal: (s) => { child.kill(s); } };
}

function git(cwd: string, ...args: string[]): void {
  const who = ['-c', 'user.name=judge', '-c', 'user.email=judge@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];
  const r = spawnSync('git', [...who, ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
}

/** This repo once more, at `to`. */
function copy(to: string): void {
  git(HERE, 'clone', '-q', resolve(HERE, '../..'), to);
  git(to, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
}

/** The changes a memory could miss, in two copies of this repo. */
async function judgeCheck(bin: string, say: Say): Promise<boolean> {
  const top = mkdtempSync('/tmp/sl-'), a = join(top, 'a'), b = join(top, 'b'), server = await serve(bin, join(top, 's'));
  let ok = true, last = '';
  /** `moves`: must the answer be another than the one before (null: either will do)? `alone`: is there no server to answer? */
  const same = (name: string, moves: boolean | null, more: readonly string[] = [], repo = a, alone = false, env: NodeJS.ProcessEnv = {}): void => {
    const kept = server.ask(['check', repo, SECRETS, '--time', ...more], '', env);
    const how = { cwd: repo, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60_000, maxBuffer: 1 << 28 } as const;
    const zero = spawnSync(bin, ['check', SECRETS, ...more], how);
    const right = kept.code === zero.status && kept.out === zero.stdout && kept.code !== 2;
    const served = /^(?:ok|compare) /.test(kept.err), good = right && served !== alone && (moves === null || (kept.out !== last) === moves);
    const why = right ? (served === alone ? 'who answered is not who should have' : 'the plant did nothing, or too much') : 'not the answer from zero';
    say(good ? `ok    ${name}` : `WRONG ${name}: ${why}; exit ${String(kept.code)} and ${String(zero.status)}\n${kept.err.slice(0, 400)}`);
    ok &&= good;
    last = kept.out;
  };
  try {
    copy(a);
    copy(b);
    const file = 'packages/contract/brand.ts', at = join(a, file), text = readFileSync(at, 'utf8');
    const plant = 'try { x(); } catch {}', blank = ' '.repeat(plant.length);
    last = 'nothing asked yet';
    same('the first question', true);
    same('asked again', false);
    writeFileSync(at, `${plant}\n${text}`);
    same('a line more', true);
    const { atime, mtime } = statSync(at);
    writeFileSync(at, `${blank}\n${text}`);
    utimesSync(at, atime, mtime);
    same('the same size, and the old time put back', true);
    writeFileSync(at, `${plant}\n${text}`);
    same('and once more at once', true);
    same('the other copy does not have it', true, [], b);
    same('the first still has it', true);
    writeFileSync(at, text);
    writeFileSync(join(a, 'packages/contract/more.ts'), `${plant}\n`);
    same('a new file', true);
    renameSync(join(a, 'packages/contract/more.ts'), join(a, 'packages/contract/moved.ts'));
    same('a new name', true);
    rmSync(join(a, 'packages/contract/moved.ts'));
    same('gone', true);
    const budget = join(a, 'shape-budget.json'), was = readFileSync(budget, 'utf8');
    writeFileSync(budget, was.replace(/"lineLength": \d+/, '"lineLength": 60'));
    same('another line length', true);
    writeFileSync(budget, was);
    same('the old line length', true);
    appendFileSync(at, 'export const p = () => Date.now();\n');
    same('a clock in a file that is no prompt', null); // the line itself may be one too many for the size budget
    same('the same file named as a prompt', true, [file]);
    same('and not named', true);
    const rule = join(a, 'packages/lint/ast-grep/rules/ban-empty-catch.yml'), said = readFileSync(rule, 'utf8');
    writeFileSync(at, `${plant}\n${text}`);
    same('a finding for a rule', true);
    writeFileSync(rule, said.replace(/^ignores:$/m, `ignores:\n  - "${file}"`));
    same('the rule lets the file off', true);
    writeFileSync(join(a, 'packages/contract/lonely.ts'), 'export const lonely = 1;\n');
    same('a module that nothing runs', true);
    appendFileSync(join(a, 'bin/siso.ts'), "import '../packages/contract/lonely.ts';\n");
    same('and now something runs it', true);
    // A caller whose git reads other settings than the server's gets its own answer: here one that ignores the new file.
    writeFileSync(join(a, 'packages/contract/more.ts'), `${plant}\n`);
    same('one more file', true);
    mkdirSync(join(top, 'git'), { recursive: true });
    writeFileSync(join(top, 'git/ignore'), 'more.ts\n');
    same('a caller with other git settings', null, [], a, true, { XDG_CONFIG_HOME: top });
    same('and one with a home of its own', null, [], a, true, { HOME: top });
    same('the first caller again', null);
    await server.kill();
    same('the server is dead', false, [], a, true);
  } finally {
    server.stop();
    rmSync(top, { recursive: true, force: true });
  }
  return ok;
}

/**
 * An answer that was made before the question, and then the tree is another one. Before every change the old answer lies ready. Each
 * change is asked about at once, and once more after it grew old while the server stood still: then nothing was heard of it, its stamps
 * are as good as any, and only the name of the tree tells the two apart.
 */
async function judgeReady(bin: string, say: Say): Promise<boolean> {
  const top = mkdtempSync('/tmp/sl-'), a = join(top, 'a'), words = join(top, 'words.toml'), check = ['check', a, `--secrets=${words}`, '--time'];
  const server = await serve(bin, join(top, 's')), lies = (r: Said): boolean => /^(?:ok|compare) ready /.test(r.err);
  let ok = true;
  const after = (name: string, old: boolean, change: () => void): void => {
    // asking again and again is what makes it ready, as soon as the last save is old enough to be told from another
    let before = server.ask(check);
    for (let i = 0; i < 5000 && !lies(before); i++) before = server.ask(check);
    if (old) server.signal('SIGSTOP');
    change();
    if (old) {
      const mark = join(top, 'mark'), now = join(top, 'now'), born = (p: string): number => { writeFileSync(p, ''); return statSync(p).ctimeMs; };
      for (const from = born(mark); born(now) < from + 100;);
      server.signal('SIGCONT');
    }
    const kept = server.ask(check), zero = spawnSync(bin, ['check', `--secrets=${words}`], { cwd: a, encoding: 'utf8', timeout: 60_000, maxBuffer: 1 << 28 });
    const right = kept.code === zero.status && kept.out === zero.stdout && kept.code !== 2, moved = zero.stdout !== before.out;
    const why = right ? (lies(before) ? 'the plant did nothing, or no server answered' : 'no answer lay ready') : 'an answer from before the change';
    const good = right && lies(before) && moved && /^(?:ok|compare) /.test(kept.err), what = `ready, then ${name}${old ? ', long ago' : ''}`;
    say(good ? `ok    ${what}` : `WRONG ${what}: ${why}; exit ${String(kept.code)} and ${String(zero.status)}\n${kept.err.slice(0, 400)}`);
    ok &&= good;
  };
  try {
    copy(a);
    const at = join(a, 'packages/contract/brand.ts'), text = readFileSync(at, 'utf8'), more = join(a, 'packages/contract/more.ts');
    const plant = 'try { x(); } catch {}', blank = ' '.repeat(plant.length), rules = readFileSync(join(HERE, 'gitleaks.toml'), 'utf8');
    const word = `${rules}\n[[rules]]\nid = "judge-word"\ndescription = "a word"\nregex = '''(judge-planted-word)'''\nkeywords = ["judge-planted-word"]\n`;
    for (const old of [false, true]) {
      writeFileSync(words, rules);
      writeFileSync(more, '// judge-planted-word\n');
      writeFileSync(at, `${blank}\n${text}`);
      after('a save', old, () => { writeFileSync(at, `${plant}\n${text}`); });
      after('the same size with the old time put back', old, () => {
        const { atime, mtime } = statSync(at);
        writeFileSync(at, `${blank}\n${text}`);
        utimesSync(at, atime, mtime);
      });
      after('a rule outside the checkout, which nobody listens to', old, () => { writeFileSync(words, word); });
      after('a new name', old, () => { renameSync(more, join(a, 'packages/contract/moved.ts')); });
      after('a file gone', old, () => { rmSync(join(a, 'packages/contract/moved.ts')); });
      after('a new file', old, () => { writeFileSync(more, `${plant}\n`); });
    }
    after('a save after more of them than the queue holds', true, () => {
      for (let i = 0; i < 9000; i++) { const f = join(a, 'packages', `crowd-${i}`); writeFileSync(f, 'x'); rmSync(f); }
      writeFileSync(at, `${plant}\n${text}`);
    });
    const heard = server.ask(['status']).out, lost = Number(/(\d+) queues lost/.exec(heard)?.[1] ?? 0);
    if (process.platform === 'linux' && lost === 0) { ok = false; say(`WRONG the queue was not lost: ${heard}`); }
    say(`      ${heard.trim()}`);
  } finally {
    server.signal('SIGCONT');
    server.stop();
    rmSync(top, { recursive: true, force: true });
  }
  return ok;
}

/** Made-up work on a small tree in two copies: what it reads depends on what it read before. Every answer given again is worked out too. */
async function judgeRecall(bin: string, say: Say, rounds: number, seed: number): Promise<boolean> {
  const top = mkdtempSync('/tmp/sl-'), server = await serve(bin, join(top, 's'));
  const roots = [join(top, 'a'), join(top, 'b')] as const, names = ['one', 'two', 'three', 'li nk', 'é'];
  const random = (from: number) => {
    let s = from >>> 0;
    return (n: number): number => { s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0; return (s >>> 8) % n; };
  };
  const rnd = random(seed), dirs = ['.', 'x', 'y', 'x/z'], paths = dirs.flatMap((d) => names.map((n) => (d === '.' ? n : `${d}/${n}`)));
  const pick = (list: readonly string[], n = rnd): string => list[n(list.length)] ?? '.', root = (): string => roots[rnd(2) === 0 ? 0 : 1];
  const work = (eyes: Eyes, q: number): string => {
    let n = random(q), out = `q${q}`;
    for (let i = 0; i < 2 + (q % 5); i++) {
      const p = pick(paths, n);
      if (!eyes.there(p)) { out += `|no ${p}`; continue; }
      const text = eyes.bytes(p).toString();
      out += `|${p}=${text}`;
      n = random(q * 31 + i + text.length * 7 + (text.codePointAt(1) ?? 0));
    }
    return q % 2 === 0 ? out : `${out}\n\n${eyes.names(pick(dirs, n)).join()}`;
  };
  const mayFail = (f: () => void): void => {
    try { f(); } catch (e) { if (!/ENOENT|ELOOP|EEXIST|ENOTDIR|EISDIR|EINVAL|ENOTEMPTY/.test(String(e))) throw e; }
  };
  const change = (d: string): void => {
    const p = join(d, pick(paths)), k = rnd(9), text = `v${rnd(3)}`;
    if (k < 3) writeFileSync(p, text); // the size it had, often within the same moment
    else if (k === 3) { const { atime, mtime } = statSync(p); writeFileSync(p, text); utimesSync(p, atime, mtime); }
    else if (k === 4) rmSync(p, { force: true });
    else if (k === 5) renameSync(p, join(d, pick(paths)));
    else if (k === 6) { rmSync(p, { force: true }); symlinkSync(join(root(), pick(paths)), p); }
    else if (k === 7) {
      for (const [from, to] of [['x', 'w'], ['y', 'x'], ['w', 'y']] as const) renameSync(join(d, from), join(d, to));
      mkdirSync(join(d, 'x/z'), { recursive: true });
    }
    else writeFileSync(join(d, pick(dirs), `extra${rnd(3)}`), '');
  };
  let asked = 0, held = 0, wrong = 0;
  try {
    for (const d of roots) {
      for (const x of dirs) mkdirSync(join(d, x), { recursive: true });
      for (const p of paths) writeFileSync(join(d, p), 'v0');
    }
    for (let r = 0; r < rounds && wrong === 0; r++) {
      mayFail(() => { change(root()); });
      for (let i = 0; i < 3; i++) {
        const d = root(), q = rnd(12), about = `judge ${q}`, got = server.ask(['recall', d, about]), { eyes, saw } = eyesOn(d);
        let now: string | null = null;
        mayFail(() => { now = work(eyes, q); });
        asked++;
        if (got.code === 0 || got.code === 4) {
          held++;
          if (got.out !== now) { wrong++; say(`WRONG recall, round ${r}: kept ${got.out}\nnow ${String(now)}`); }
        } else if (got.code !== 3 || got.err.startsWith('no server')) { wrong++; say(`WRONG recall, round ${r}: exit ${String(got.code)} ${got.err}`); }
        else if (now !== null && server.ask(['keep', about], `${saw.join('\n')}\n\n${String(now)}`).code !== 0) { wrong++; say(`WRONG keep, round ${r}`); }
      }
    }
  } finally {
    server.stop();
    rmSync(top, { recursive: true, force: true });
  }
  const ok = wrong === 0 && held > 0;
  say(`${ok ? 'ok   ' : 'WRONG'} recall: ${asked} questions, ${held} answered from the memory, ${wrong} wrong (seed ${seed})`);
  return ok;
}

const build = process.env['ONEPASS_BIN'];
if (build !== undefined) {
  const bin = resolve(build), judged = async (judge: (say: Say) => Promise<boolean>): Promise<void> => {
    const lines: string[] = [], ok = await judge((line) => { lines.push(line); });
    process.stdout.write(`${lines.join('\n')}\n`);
    assert.ok(ok, lines.filter((l) => l.startsWith('WRONG')).join('\n'));
  };
  // The module graph is judged with it, on every machine: a build whose graph was not held against a known tree cannot be pinned green.
  await import('./judge-graph.test.ts');
  test('no change to a checkout gets an answer from before it', () => judged((say) => judgeCheck(bin, say)));
  test('an answer that lay ready is for the tree it was made from and no other', () => judged((say) => judgeReady(bin, say)));
  test('an answer kept for another tool is given only while it is true', () =>
    judged((say) => judgeRecall(bin, say, Number(process.env['JUDGE_ROUNDS'] ?? 300), Number(process.env['JUDGE_SEED'] ?? 1))));
}

for (const [name, recall] of [['says something old', 'printf old; exit 0'], ['never answers', 'exit 3']] as const) {
  test(`the judge objects to a memory that ${name}`, async () => {
    const dir = mkdtempSync('/tmp/sl-judged-'), bin = join(dir, 'onepass'), lines: string[] = [];
    try {
      writeFileSync(bin, `#!/bin/sh\ncase "$2" in recall) ${recall};; keep) cat >/dev/null;; esac\n`, { mode: 0o755 });
      assert.equal(await judgeRecall(bin, (line) => { lines.push(line); }, 5, 1), false);
      assert.match(lines.at(-1) ?? '', name === 'never answers' ? /^WRONG recall: 15 questions, 0 answered/ : /^WRONG recall: .* [1-9]\d* wrong/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
