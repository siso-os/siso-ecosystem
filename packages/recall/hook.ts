// Loaded first in a test's process: `SISO_RECALL=shadow node --import packages/recall/hook.ts a.test.ts`. Off unless it is asked for.
//   shadow   every program really runs, under the recorder. When an answer would have been given back it is held against what the program
//            now did, and a difference is a red line in the report (SISO_RECALL_REPORT)
//   give     a stored answer is given back by play.c, a program like any other for the test: same pipes, same end
// The rule that decides is the proved one of packages/proved-skip; it is asked here through SISO_RECALL_HOLDS, the program Rattle built.
import child, { ChildProcess } from 'node:child_process';
import { hash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Answers, putBack } from './answers.ts';
import type { Start } from './answers.ts';
import { learn } from './learn.ts';

interface SpawnOptions { file: string; args?: string[]; cwd?: string; envPairs?: string[]; stdio?: readonly unknown[] | string; detached?: boolean; [k: string]: unknown }
interface SpawnResult { status: number | null; signal: string | null; error?: number; output: (Buffer | null)[] | null }
interface Binding { spawn(o: SpawnOptions): SpawnResult }
type Launch = (this: ChildProcess, o: SpawnOptions) => number;

const mode = process.env['SISO_RECALL'];
if (mode === 'shadow' || mode === 'give') watch(mode);

/** Why this start can never be answered from the store, or null. All of it is known before the program runs. */
export function notAsked(o: SpawnOptions, sync: boolean): string | null {
  const io = kinds(o.stdio);
  if (o.detached) return 'is meant to outlive the test';
  if ((o.args?.[0] ?? o.file) !== o.file) return 'is started under another name';
  if (io.length > 3) return 'has more than the three usual streams';
  if (io.slice(1).some((k) => k !== 'pipe' && k !== 'ignore')) return 'writes to a stream it shares with the test';
  if (io[0] !== 'ignore' && !(sync && io[0] === 'pipe')) return 'may still be sent something by the test';
  return null;
}
function kinds(stdio: SpawnOptions['stdio']): string[] {
  return (typeof stdio === 'string' || stdio === undefined ? [stdio, stdio, stdio] : stdio).map((x) => {
    if (x === null || x === undefined) return 'pipe';
    if (typeof x === 'string') return x;
    return typeof x === 'object' && 'type' in x && typeof x.type === 'string' ? x.type : 'shared';
  });
}

function watch(how: 'shadow' | 'give'): void {
  const need = (k: string): string => { const v = process.env[k]; if (!v) throw new Error(`recall: ${k} is not set`); return v; };
  const recorder = need('SISO_RECALL_RECORDER'), rule = need('SISO_RECALL_HOLDS'), play = need('SISO_RECALL_PLAY'), report = need('SISO_RECALL_REPORT'), store = new Answers(need('SISO_RECALL_STORE'));
  const names = process.env['SISO_RECALL_NAMES'];
  if (names) steadyNames(names);
  const settings = Object.keys(process.env).filter((k) => k.startsWith('SISO_RECALL')), own = fs.realpathSync(tmpdir());
  for (const k of settings) delete process.env[k]; // no program a test starts sees that it is watched
  const { appendFileSync, mkdtempSync, rmSync } = fs, now = performance.now.bind(performance), clock = Date.now;
  const binding = (process as unknown as { binding(n: string): Binding }).binding('spawn_sync'), really = binding.spawn;
  const launch: Launch = Reflect.get(ChildProcess.prototype, 'spawn');
  let running = 0;
  const say = (o: object): void => { appendFileSync(report, `${JSON.stringify(o)}\n`); };
  const holds = (kept: Buffer, today: Buffer): boolean => {
    const size = (b: Buffer): Buffer => { const n = Buffer.alloc(4); n.writeUInt32LE(b.length); return n; };
    const r = really.call(binding, { file: rule, args: [rule], envPairs: [], stdio: [{ type: 'pipe', readable: true, writable: false, input: Buffer.concat([size(kept), kept, size(today), today]) }, { type: 'pipe', readable: false, writable: true }, { type: 'ignore' }] });
    return r.status === 0 && r.output?.[1]?.toString().trim() === '1';
  };
  const env = (o: SpawnOptions): Record<string, string> => { const e: Record<string, string> = {}; for (const l of o.envPairs ?? Object.entries(process.env).map(([k, v]) => `${k}=${v}`)) { const at = l.indexOf('=', 1); if (!(l.slice(0, at) in e)) e[l.slice(0, at)] = l.slice(at + 1); } return e; };
  const startOf = (o: SpawnOptions): Start => {
    const first = typeof o.stdio === 'object' ? o.stdio[0] : null, input = typeof first === 'object' && first !== null && 'input' in first && ArrayBuffer.isView(first.input) ? first.input : null;
    return { file: o.file, args: (o.args ?? []).slice(1), cwd: resolve(o.cwd ?? process.cwd()), io: kinds(o.stdio), stdin: input === null || input.byteLength === 0 ? '' : hash('sha256', input), env: env(o) };
  };

  /** Everything that happens around one start. `begin` says what to start instead; `end` is told how it went. */
  function around(o: SpawnOptions, sync: boolean): { readonly go: SpawnOptions; end(code: number | null, signal: string | null, out: () => readonly [Buffer, Buffer]): void } {
    const why = notAsked(o, sync), s = startOf(o), t0 = now(), hit = why === null ? store.find(s, holds) : null, asked = now() - t0;
    const line = { program: s.file, args: s.args.slice(0, 6), sync, asked: Math.round(asked) };
    if (why !== null) return { go: o, end: () => say({ ...line, not: [why] }) };
    if (hit !== null && how === 'give') {
      putBack(hit.at, hit.answer.left);
      say({ ...line, given: true, saved: hit.answer.ms });
      return { go: { ...o, file: play, args: [play, hit.at, String(hit.answer.code)], envPairs: [], stdio: typeof o.stdio === 'object' ? [{ type: 'ignore' }, ...o.stdio.slice(1)] : o.stdio }, end: () => undefined };
    }
    const folder = mkdtempSync(join(store.root, '.run-')), options = s.env['NODE_OPTIONS'], alone = sync && running === 0, startedAt = clock(), t1 = now();
    const pairs = [...Object.entries(s.env).filter(([k]) => k !== 'NODE_OPTIONS').map(([k, v]) => `${k}=${v}`), `NODE_OPTIONS=${options ? `${options} ` : ''}--import=${join(import.meta.dirname, 'measure/ready.mjs')}`, `REC_BEFORE=${folder}`];
    return {
      go: { ...o, file: recorder, args: ['rec', join(folder, 'trace'), s.file, ...s.args], envPairs: pairs },
      end(code, signal, out) {
        const ms = Math.round(now() - t1);
        try {
          if (code === null || signal !== null) { say({ ...line, ms, not: ['was ended by a signal or a limit'] }); return; }
          const l = learn(folder, s, store, own, startedAt, alone), [o1, o2] = out();
          if (hit !== null) {
            const a = hit.answer, differs = [a.code === code ? '' : 'exit code', fs.readFileSync(join(hit.at, 'out')).equals(o1) ? '' : 'output', fs.readFileSync(join(hit.at, 'err')).equals(o2) ? '' : 'errors', sameLeft(hit.at, a.left, l.left) ? '' : 'files'].filter((x) => x !== '');
            say({ ...line, ms, would: true, ...(differs.length > 0 ? { WRONG: differs, at: hit.at } : {}) });
          } else if (l.lost.length > 0) say({ ...line, ms, not: l.lost.slice(0, 12) });
          else { store.keep(s, { schema: 'siso.recall/1', code, inputs: l.inputs, states: l.states, left: l.left, ms }, o1, o2); say({ ...line, ms, kept: l.inputs.length }); }
        } catch (e) { say({ ...line, ms, not: [`could not be followed: ${e instanceof Error ? e.message : String(e)}`] }); }
        finally { rmSync(folder, { recursive: true, force: true }); }
      },
    };
  }
  const none = Buffer.alloc(0);
  binding.spawn = (o) => {
    const a = around(o, true), r = really.call(binding, a.go);
    a.end(r.error ? null : r.status, r.signal, () => [r.output?.[1] ?? none, r.output?.[2] ?? none]);
    return r;
  };
  const spawn: Launch = function (o) {
    const a = around(o, false), failed = launch.call(this, a.go);
    if (failed) return failed;
    running++;
    Object.assign(this, { spawnfile: o.file, spawnargs: o.args });
    const parts: [Buffer[], Buffer[]] = [[], []];
    for (const [i, s] of [this.stdout, this.stderr].entries()) if (s) { const push = s.push; s.push = (c: Buffer | null, enc?: BufferEncoding) => { if (c) parts[i]?.push(c); return push.call(s, c, enc); }; }
    this.once('exit', () => { running--; });
    this.once('close', (code: number | null, signal: string | null) => a.end(code, signal, () => [Buffer.concat(parts[0]), Buffer.concat(parts[1])]));
    return 0;
  };
  Reflect.set(ChildProcess.prototype, 'spawn', spawn);
  void child;
  syncBuiltinESMExports();
}
/** A test's temporary folders get the same names every time it runs, so no name ever has to be put back into a stored answer. One that is
 *  there already is passed over, as mkdtemp does. The test's own TMPDIR must be the same each time, and one run at a time may use it. */
function steadyNames(test: string): void {
  const seen = new Map<string, number>(), { mkdirSync, mkdtempSync, mkdtemp } = fs, later = fs.promises.mkdtemp;
  const make = (prefix: string): string => {
    for (;;) {
      const n = (seen.get(prefix) ?? 0) + 1, at = `${prefix}${hash('sha256', `${test}\0${prefix}\0${n}`).slice(0, 6)}`;
      seen.set(prefix, n);
      try { mkdirSync(at, { mode: 0o700 }); return at; } catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) throw e; }
    }
  };
  const plain = (p: unknown, o: unknown): p is string => typeof p === 'string' && (o === undefined || typeof o === 'function');
  Reflect.set(fs, 'mkdtempSync', (p: string, o?: BufferEncoding) => plain(p, o) ? make(p) : mkdtempSync(p, o));
  Reflect.set(fs, 'mkdtemp', (p: string, o: unknown, cb: unknown = o) => {
    if (!plain(p, o) || typeof cb !== 'function') { Reflect.apply(mkdtemp, fs, [p, o, cb]); return; }
    let at: string | undefined, bad: unknown = null;
    try { at = make(p); } catch (e) { bad = e; }
    process.nextTick(cb, bad, at);
  });
  Reflect.set(fs.promises, 'mkdtemp', async (p: string, o?: BufferEncoding) => plain(p, o) ? make(p) : later(p, o));
}
function sameLeft(at: string, kept: readonly (readonly [string, string, number, string])[], today: readonly (readonly [string, string, number, string])[]): boolean {
  return kept.length === today.length && kept.every(([p, what, m, body], i) => { const t = today[i]; return t !== undefined && t[0] === p && t[1] === what && t[2] === m && (what === 'file' ? fs.readFileSync(join(at, body), 'latin1') : body) === t[3]; });
}
