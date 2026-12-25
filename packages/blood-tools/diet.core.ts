// The rule of diet_fast.blood in TypeScript: long command output cut to a cap. The first lines, one line that says how to get the rest,
// the last lines. The envelope is siso-spill's, so its handles go on working. The caller stores the log and names it; nothing here hashes.
import { UNREAD, type Answer } from './answer.core.ts';

const HEADER = /^siso\.diet\/1 cap=(\d{1,9}) line=(\d{1,9}) exit=(\d{1,3}) handle=([0-9a-z]{1,64}) label=([\w.-]{0,32})$/;
const MIN_CAP = 500;
const commas = (n: number): string => String(n).replace(/\B(?=(?:\d{3})+$)/g, ',');

/** A line of at most `width` bytes (0: any), cut where a UTF-8 character starts, and how many bytes it lost. */
function cut(line: string, width: number): string {
  const end = line.endsWith('\n') ? line.length - 1 : line.length;
  if (width === 0 || end <= width) return line;
  let at = width;
  while (at > 0 && /[\x80-\xbf]/.test(line.charAt(at))) at--;
  return `${line.slice(0, at)}[+${end - at} B]${line.slice(end)}`;
}

/** How many of these lines, from the first on, fit in `room` bytes. */
function fit(lines: readonly string[], room: number): number {
  let left = room, n = 0;
  for (const line of lines) {
    left -= line.length;
    if (left < 0) break;
    n++;
  }
  return n;
}

/** `siso.diet/1 cap=N line=N exit=N handle=H label=L`, a line break, then the output as it came. A failure (exit) is never cut. */
export function diet(input: string): Answer {
  const stop = input.indexOf('\n'), header = stop < 0 ? null : HEADER.exec(input.slice(0, stop));
  if (header === null) return UNREAD;
  const [, cap = '', line = '', exit = '', handle = '', label = ''] = header;
  const body = input.slice(stop + 1), room = Math.max(MIN_CAP, Number(cap)), width = Number(line);
  if (Number(exit) > 0 || body.length <= room) return { exit: 0, out: body };
  const lines = body.split(/(?<=\n)/).map((l) => cut(l, width)), first = Math.floor(room * 6 / 10);
  const top = fit(lines, first), last = lines.length - fit(lines.slice(top).toReversed(), Math.floor(room * 3 / 10));
  const head = top === 0 ? body.slice(0, first) : lines.slice(0, top).join('');
  const elided = `elided lines ${top + 1}-${last}; More: siso-spill show ${handle} --lines ${top + 1}:${Math.min(last, top + 81)} | --grep PAT`;
  const where = top === 0 ? `showing bytes 0-${first}; More: siso-spill cat ${handle} --bytes ${first}:${first + 4000}`
    : top === last ? `lines cut at ${width} B` : elided;
  const size = `${label === '' ? '' : `${label} `}${commas(body.length)} B ${commas(lines.length)} lines`;
  const mark = `[siso-spill ${handle} ${size}; ${where}; exact bytes: siso-spill cat ${handle}]\n`;
  return { exit: 0, out: `${head}${head.endsWith('\n') ? '' : '\n'}${mark}${lines.slice(last).join('')}` };
}
