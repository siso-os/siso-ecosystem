// What every drill does around its cases: read the file that describes your program, run, say it plainly, exit 0, 1 or 2.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord } from '../../contract/contract.api.ts';

export interface Running { readonly url: string; stop(): void; log?(): string }
export interface DrillResult {
  readonly name: string; readonly about: string; readonly ok: boolean; readonly expected: unknown; readonly got: unknown;
  /** The last things that were asked and answered. Without them an agent makes up a reason of its own (S19-059). */
  readonly asked?: readonly string[];
  /** What the program has to do instead. */
  readonly mend?: string;
}
/** What is wrong, said by somebody who also knows how to mend just this. */
export class Told extends Error {
  readonly mend: string;
  constructor(got: string, mend: string) { super(got); this.mend = mend; }
}
export interface DrillReport { readonly results: readonly DrillResult[]; /** Cases nobody ran, each with its reason. */ readonly notTried?: readonly string[] }

export function formatDrill(name: string, { results, notTried = [] }: DrillReport): string {
  const say = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));
  // What is wrong comes last: whoever reads only the end must see it.
  const right = results.filter((r) => r.ok).map((r) => r.name), wrong = results.filter((r) => !r.ok);
  const lines = [...(right.length === 0 ? [] : [`ok     ${right.join(', ')}`]), ...notTried.map((n) => `not tried  ${n}`),
    ...wrong.flatMap((r) => [`WRONG  ${r.name}: ${r.about}`, `         should be ${say(r.expected)}`, `         but it is ${say(r.got)}`,
      ...(r.asked ?? []).map((a) => `         asked     ${a}`), ...(r.mend === undefined ? [] : [`         mend it   ${r.mend}`])])];
  const skipped = notTried.length === 0 ? '' : `, ${notTried.length} not tried`;
  const verdict = wrong.length === 0 ? `all ${results.length} right` : `${wrong.length} of ${results.length} wrong`;
  return `${lines.join('\n')}\n${name}: ${verdict}${skipped}\n`;
}

interface Command<T> {
  readonly name: string;
  /** What the file describes: a shop, a site. */
  readonly kind: string;
  /** A whole file to copy. */
  readonly example: string;
  /** What the file must export, in words. */
  readonly needs: string;
  is(v: unknown): v is T;
  drill(described: T): Promise<DrillReport>;
}

export async function drillCli<T>(command: Command<T>, args: readonly string[]): Promise<number> {
  const { name, kind, example, needs } = command, [file] = args;
  if (file === undefined || file.startsWith('-') || args.length > 1) {
    process.stderr.write(`usage: siso ${name} <${kind} file>\nTo write one, copy ${example}\n`);
    return 2;
  }
  try {
    const loaded: unknown = await import(pathToFileURL(resolve(file)).href), described = isRecord(loaded) ? loaded['default'] : undefined;
    if (!command.is(described)) throw new Error(`${file} must export ${needs} as its default`);
    const report = await command.drill(described);
    process.stdout.write(formatDrill(name, report));
    return report.results.every((r) => r.ok) ? 0 : 1;
  } catch (e) {
    process.stderr.write(`siso ${name}: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}
