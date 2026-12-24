// Node's own TAP, and one line behind it: `# files ended 3 of 4, not t/a.test.ts`. Node sums a file up by name only when the file's root test
// ended. A file that ends the process itself with exit 0, or has no test, is a pass to node and hides what had not run; here it has no sum.
// Node loads this through --test-reporter (`tellEnds` in harness.ts). It writes last, so nothing a test prints can stand in its place.
// Node loads its TypeScript compiler for this one file, 36 ms of processor a run, so only a run that can count as green gets it (`runCmd`).
import { resolve } from 'node:path';
import { tap } from 'node:test/reporters';
import type { TestEvent } from 'node:test/reporters';

export default async function* tapEnded(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const begun = new Map<string, string>(), ended = new Set<string>();
  async function* seen(): AsyncGenerator<TestEvent> {
    for await (const e of source) {
      // A file with a process of its own is a test named by its path. Files that share one have none: there, ending it early ends the summary too.
      if (e.type === 'test:dequeue' && e.data.file !== undefined && resolve(e.data.name) === e.data.file) begun.set(e.data.file, e.data.name);
      else if (e.type === 'test:summary' && e.data.file !== undefined) ended.add(e.data.file);
      yield e;
    }
  }
  yield* tap(seen());
  const open = [...begun].flatMap(([file, name]) => (ended.has(file) ? [] : [name]));
  yield `# files ended ${begun.size - open.length} of ${begun.size}${open.length ? `, not ${open.join(' ')}` : ''}\n`;
}
