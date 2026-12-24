// A node:test reporter that writes one JSON line per finished test or suite (and per output line under process
// isolation), so the runner can attribute every result to its file in either isolation mode. node loads it through
// --test-reporter; the runner never imports it. Fields: t pass|fail|out|end, file, name, nesting, suite, ms, skip, todo, msg.
import { Transform } from 'node:stream';
import type { TransformCallback } from 'node:stream';

const rec = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {});
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The NDJSON line for one runner event, or '' for events the runner does not need. */
export function eventLine(event: unknown): string {
  const e = rec(event);
  const type = text(e['type']);
  const d = rec(e['data']);
  if (type === 'test:stdout' || type === 'test:stderr') return `${JSON.stringify({ t: 'out', file: text(d['file']), msg: text(d['message']) })}\n`;
  // Node sums a file up when its own root test ends, and never when the file ended the process itself: exit 0 alone does not say it.
  if (type === 'test:summary') return `${JSON.stringify({ t: 'end', file: text(d['file']) })}\n`;
  if (type !== 'test:pass' && type !== 'test:fail') return '';
  const details = rec(d['details']);
  const err = rec(details['error']);
  const msg = text(rec(err['cause'])['message']) || text(err['message']);
  return `${JSON.stringify({
    t: type === 'test:pass' ? 'pass' : 'fail', file: text(d['file']), name: text(d['name']), nesting: d['nesting'],
    suite: details['type'] === 'suite', ms: details['duration_ms'], skip: d['skip'] !== undefined && d['skip'] !== false,
    todo: d['todo'] !== undefined && d['todo'] !== false, msg: msg.slice(0, 2000),
  })}\n`;
}

export default new Transform({
  writableObjectMode: true,
  transform(event: unknown, _encoding: BufferEncoding, done: TransformCallback): void {
    done(null, eventLine(event));
  },
});
