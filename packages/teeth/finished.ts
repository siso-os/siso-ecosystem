// A second reporter beside node's own: it names each test file that ended before its tests were done. A test that calls
// process.exit(0) hides every test after it, and node still counts the file as passed, with exit 0.
// Node announces each file it starts under the file's own name, and sends that file's summary only when its root test ended.
// `# unfinished FILE` names a file without one. Files that share one process are not announced: when one of them ends that
// process, node's whole summary is missing, which is red already.
import { relative, resolve } from 'node:path';
import { isRecord } from '../contract/contract.api.ts';

/** The arguments that make `node --test` print its TAP report and, after it, what this reporter says. */
export const FINISHED_REPORTERS = [
  '--test-reporter=tap', '--test-reporter-destination=stdout', `--test-reporter=${import.meta.filename}`, '--test-reporter-destination=stdout',
] as const;

async function* finished(events: AsyncIterable<unknown>): AsyncGenerator<string> {
  const started = new Set<string>(), ended = new Set<string>();
  for await (const e of events) {
    if (!isRecord(e) || !isRecord(e['data']) || typeof e['data']['file'] !== 'string') continue;
    const { file, name } = e['data'];
    if (e['type'] === 'test:summary') ended.add(file);
    else if (e['type'] === 'test:enqueue' && typeof name === 'string' && resolve(name) === file) started.add(file);
  }
  for (const file of started) if (!ended.has(file)) yield `# unfinished ${relative('', file)}\n`;
}
export default finished;

/** Why a report made with FINISHED_REPORTERS is no pass, or '' when it names no file. */
export function unfinished(report: string): string {
  const files = [...report.matchAll(/^# unfinished (.+)$/gm)].map((m) => m[1] ?? '');
  return files.length === 0 ? '' : `ended before all its tests were done: ${files.join(', ')}`;
}
