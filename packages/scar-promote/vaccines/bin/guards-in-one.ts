// guards-in-one: old bugs put back one after another in one thread (one-by-one.ts), in a copy of the repo. Starting node and reading the same
// files again is most of what a guard costs when each bug has a process of its own.
//   guards-in-one.ts <repo> <asks.json> <answer.json> <timeout ms for one test>
// Every guard runs without a bug before the first bug and again after the last. The answer names the bugs a guard went red for, by the
// test that did. It is given only when every guard was green both times and nothing was left behind; if not, it says why and names none.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from 'node:test';
import type { TestEvent } from 'node:test/reporters';
import { parseJson } from '../../../contract/contract.api.ts';
import { fastClone, INFRA_FAILURE, LINKED, markOwner, reapNaming, removeCopy, SKIP_COPY, treeSha } from '../../../truth/index.ts';
import type { Answer, Ask } from '../in-one.ts';
import { prepare } from './one-by-one.ts';
import type { Run } from './one-by-one.ts';

/** The test failed because it noticed something, and not because it could not run. */
function noticed(e: Extract<TestEvent, { type: 'test:fail' }>): boolean {
  const { error } = e.data.details, { cause } = error;
  return Reflect.get(error, 'failureType') === 'testCodeFailure' && cause instanceof Error && Reflect.get(cause, 'code') === 'ERR_ASSERTION'
    && !INFRA_FAILURE.test(cause.message);
}

async function answerTo(repo: string, asks: readonly Ask[], timeout: number, done: (a: Answer) => void): Promise<void> {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'siso-ach-'))), root = join(temp, 'repo'), starter = process.ppid;
  markOwner(temp);
  const end = (red: Answer['red'], why: string | null): void => {
    process.chdir('/');
    reapNaming(temp);
    removeCopy(temp);
    done({ red, why });
    process.exit(0);
  };
  setInterval(() => { if (process.ppid !== starter) end({}, 'whoever asked is gone'); }, 500).unref();
  await fastClone(repo, root, { skip: SKIP_COPY });
  for (const name of LINKED) if (existsSync(join(repo, name))) symlinkSync(join(repo, name), join(root, name), 'dir');
  mkdirSync(join(temp, 'runs'));
  process.chdir(root);
  const asTheyAre = [...new Set(asks.map((a) => a.guard))].map((guard): Run => ({ guard })), runs: readonly Run[] = [...asTheyAre, ...asks, ...asTheyAre];
  const file = join(temp, 'runs', 'runs.mjs'), sha = treeSha(root);
  writeFileSync(file, `import { inOrder } from ${JSON.stringify(new URL('./one-by-one.ts', import.meta.url).href)};\nawait inOrder();\n`);
  prepare({ root, temp, runs, spoiled: (why) => { end({}, why); } });
  const said = runs.map(() => ({ passed: 0, other: 0, red: null as string | null }));
  let at = -1;
  for await (const e of run({ files: [file], isolation: 'none', concurrency: 1, timeout })) {
    if (e.type === 'test:start' && e.data.nesting === 0) at = Number(/^@@(\d+)$/.exec(e.data.name)?.[1] ?? -1);
    const s = said[at];
    if (s === undefined || (e.type !== 'test:pass' && e.type !== 'test:fail') || e.data.nesting === 0) continue;
    if (e.type === 'test:pass' && e.data.skip === undefined && e.data.todo === undefined) { if (e.data.details.type !== 'suite') s.passed++; }
    else { s.other++; if (e.type === 'test:fail' && e.data.details.type !== 'suite' && noticed(e)) s.red ??= e.data.name; }
  }
  const hollow = runs.findIndex(({ plant }, i) => plant === undefined && (said[i]?.other !== 0 || said[i].passed === 0));
  if (hollow !== -1) end({}, `${runs[hollow]?.guard ?? ''} was not green without a bug (run ${String(hollow)})`);
  if (treeSha(root) !== sha || existsSync(join(root, '.out'))) end({}, 'a run changed the copy of the repo they share');
  end(Object.fromEntries(asks.flatMap(({ id }, i) => {
    const red = said[asTheyAre.length + i]?.red;
    return typeof red === 'string' ? [[id, red]] : [];
  })), null);
}

if (import.meta.main) {
  const [repo = '', asks = '', out = '', timeout = ''] = process.argv.slice(2);
  await answerTo(realpathSync(repo), parseJson(readFileSync(asks, 'utf8')) as readonly Ask[], Number(timeout),
    (a) => { writeFileSync(out, JSON.stringify(a)); });
}
