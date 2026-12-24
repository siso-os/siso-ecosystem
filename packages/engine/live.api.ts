// The memory of this machine, for any program: "is this answer still true, and give it to me". The program behind it (siso-live) is
// one resident process a user. An answer is kept with everything its maker saw of the disk, and given again wherever
// all of that is seen again, in this checkout or another. What else the answer depends on (the tool's version, its arguments, the
// environment) belongs in `about`: two askers with the same `about` must mean the same work.
// Off by default: SISO_LIVE=1 turns it on, and `onepass live serve` has to run (siso-check starts it). Without either the work is done:
// the same answer, later. Today's six tools have no part in this, so a change to them does not stop it; a changed source does.
import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { sha256 } from '../contract/contract.api.ts';
import { onePass, type Ways } from './index.ts';

/** The work's only eyes. What it learns of the disk in any other way is a dependency the memory does not know of. */
export interface Eyes {
  bytes(path: string): Buffer;
  /** Is something there, a dangling link included? */
  there(path: string): boolean;
  /** The names in a folder, sorted. */
  names(path: string): string[];
}
/** `bin`: the program from `liveBin`, or null to do the work without asking. */
export interface Question { readonly root: string; readonly about: string; readonly bin: string | null }

export async function liveBin(repo: string, ways: Ways = {}): Promise<string | null> {
  if (process.env['SISO_LIVE'] !== '1') return null;
  const got = await onePass(repo, null, ways);
  return 'bin' in got ? got.bin : null;
}

const HELD = 0, PROVE = 4; // the program's exit codes: it holds; it holds, but work it out as well and compare
const kindOf = (e: Dirent): string => (e.isFile() ? 'f' : e.isDirectory() ? 'd' : e.isSymbolicLink() ? 'l' : 'o');

/** Eyes on `root` that write down what they see, a line each. */
export function eyesOn(root: string): { readonly eyes: Eyes; readonly saw: readonly string[] } {
  const saw: string[] = [], at = (p: string): string => (isAbsolute(p) ? p : join(root, p));
  return { saw, eyes: {
    bytes: (p) => { const b = readFileSync(at(p)); saw.push(`bytes ${sha256(b)} ${p}`); return b; },
    there: (p) => { const yes = lstatSync(at(p), { throwIfNoEntry: false }) !== undefined; saw.push(`there ${yes ? 'yes' : 'no'} ${p}`); return yes; },
    names: (p) => {
      const list = readdirSync(at(p), { withFileTypes: true });
      const lines = list.map((e) => Buffer.from(`${kindOf(e)} ${e.name}`)).toSorted((x, y) => Buffer.compare(x, y));
      saw.push(`names ${sha256(Buffer.concat(lines.flatMap((l) => [l, Buffer.from('\n')])))} ${p}`);
      return list.map((e) => e.name).toSorted();
    },
  } };
}

/** The answer to a question: kept if it still holds, else worked out and kept. A failing `work` keeps nothing. */
export function remembered(q: Question, work: (eyes: Eyes) => string): string {
  const { bin } = q, fresh = (): { answer: string; saw: readonly string[] } => {
    const { eyes, saw } = eyesOn(q.root);
    return { answer: work(eyes), saw };
  };
  if (bin === null) return fresh().answer;
  const run = (args: readonly string[], input = ''): { code: number | null; out: string } => {
    const r = spawnSync(bin, ['live', ...args], { input, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'ignore'] });
    return { code: r.status, out: r.stdout ?? '' };
  };
  const ask = (): { code: number | null; out: string } => run(['recall', q.root, q.about]);
  const kept = ask();
  if (kept.code === HELD) return kept.out;
  const now = fresh();
  if (kept.code === PROVE) {
    if (now.answer === kept.out) return now.answer;
    // The files may have changed in between. Only a memory that says the old thing again, when the work still says another, is wrong.
    const again = ask(), last = fresh();
    if ((again.code === HELD || again.code === PROVE) && again.out !== last.answer && last.answer === now.answer) {
      process.stderr.write(`siso-live: the kept answer to "${q.about}" was wrong; this one was worked out\n`);
      run(['differs', q.about, 'the kept answer was not the one worked out']);
    }
    return last.answer;
  }
  if (!now.saw.some((l) => l.includes('\n'))) run(['keep', q.about], `${now.saw.join('\n')}\n\n${now.answer}`);
  return now.answer;
}
