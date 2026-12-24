// guards-in-one: many runs of guards in one process, each in a thread of its own. The old bugs' check needs a guard once as it is and
// once per bug; a `node --test` for each spends most of its time on starting Node and reading the same files again.
//   guards-in-one.ts <repo> <asks.json> <answers.json> <timeout ms> <at once>
// It works in a copy of the repo. A thread has its own globals, environment, modules and TMPDIR, so nothing one run leaves there is seen
// by the next. What they do share is the copy: when that is not at the end what it was at the start, no answer is given at all.
// The bug is put in while the file is loaded, never on the disk, so a guard that reads the file or starts a program does not see it.
// That is why only a red counts here: whoever asks runs a guard that stayed green with its bug again, the slow way.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { mapBounded, parseJson } from '../../contract/contract.api.ts';
import { fastClone, LINKED, markOwner, reapNaming, removeCopy, SKIP_COPY, treeSha } from '../../truth/index.ts';
import type { Answer, Ask } from '../in-one.ts';
import type { Said, Start } from './one-guard.ts';

/** One run. null: the thread ended or was stopped without an answer. */
const inThread = (start: Start, dir: string): Promise<Said | null> => new Promise((done) => {
  mkdirSync(dir);
  const worker = new Worker(new URL('./one-guard.ts', import.meta.url), {
    workerData: start, env: { ...process.env, TMPDIR: dir }, stdout: true, stderr: true, // its own of each
  });
  let said: Said | null = null;
  const late = setTimeout(() => { void worker.terminate(); }, start.timeoutMs);
  worker.once('message', (m: Said) => { said = m; void worker.terminate(); });
  worker.once('error', () => { /* it ended: 'exit' comes next, with no answer */ });
  worker.once('exit', () => { clearTimeout(late); done(said); });
});

async function answersTo(repo: string, asks: readonly Ask[], timeoutMs: number, jobs: number): Promise<readonly Answer[]> {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'siso-ach-'))), root = join(work, 'repo'), kept = new Map<string, string>(), answers: Answer[] = [];
  markOwner(work);
  try {
    await fastClone(repo, root, { skip: SKIP_COPY });
    for (const name of LINKED) if (existsSync(join(repo, name))) symlinkSync(join(repo, name), join(root, name), 'dir');
    process.chdir(root);
    const before = treeSha(root);
    // The guards as they are go first: they read the files the runs with a bug then share.
    const inOrder = asks.toSorted((a, b) => Number(a.plant !== undefined) - Number(b.plant !== undefined));
    await mapBounded(inOrder, Math.min(jobs, availableParallelism()), async (ask) => {
      const said = await inThread({ root, ask, timeoutMs, kept }, join(work, `t${String(inOrder.indexOf(ask))}`));
      for (const [url, source] of said?.read ?? []) kept.set(url, source);
      if (said !== null) answers.push(said.answer);
    });
    return treeSha(root) === before && !existsSync(join(root, '.out')) ? answers : [];
  } finally {
    process.chdir(tmpdir());
    reapNaming(basename(work));
    removeCopy(work);
  }
}

if (import.meta.main) {
  const [repo = '', asks = '', out = '', timeoutMs = '', jobs = ''] = process.argv.slice(2);
  const starter = process.ppid;
  setInterval(() => { if (process.ppid !== starter) process.exit(143); }, 500).unref();
  const list = parseJson(readFileSync(asks, 'utf8')) as readonly Ask[];
  writeFileSync(out, JSON.stringify(await answersTo(realpathSync(repo), list, Number(timeoutMs), Number(jobs))));
  process.exit(0);
}
