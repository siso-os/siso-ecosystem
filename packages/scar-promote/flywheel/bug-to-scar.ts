// A fixed bug becomes a row of SCARS.json that can put it back, and the start of a test that goes red when somebody does. Pure: the
// caller reads the file, appends the row and writes the test. `search` is the fixed text as it stands, `replace` the bug.
import { posix } from 'node:path';
import { isRecord } from '../../contract/contract.api.ts';
import { readPlants } from '../../vaccines/index.ts';

export interface ScarRow {
  readonly id: string; readonly title: string; readonly machineGuard: string; readonly safeToDeleteWhen: string;
  readonly plant: { readonly file: string; readonly search: string; readonly replace: string };
}
export interface CompiledScar {
  readonly row: ScarRow;
  /** The text for `guardTest`, if that file is not there yet. */
  readonly guard: string;
}

/** `source` is the text of the bug's `targetFile`, `taken` the ids the ledger has. Throws when the bug could not be put back exactly. */
export function compileBugToScar(bug: unknown, source: string, taken: readonly string[] = []): CompiledScar {
  const refuse = (why: string): never => { throw new Error(`bug-to-scar: ${why}`); };
  const raw = (key: string): string => { const v = isRecord(bug) ? bug[key] : undefined; return typeof v === 'string' ? v : refuse(`${key} is missing`); };
  const text = (key: string): string => raw(key).trim() || refuse(`${key} is empty`);
  const id = text('id'), file = text('targetFile'), search = raw('search'), replace = raw('replace');
  if (!/^[A-Z]+-\d{3,}$/.test(id)) refuse(`the id ${id} must look like SCAR-043`);
  if (taken.includes(id)) refuse(`${id} is taken`);
  const row = { id, title: text('title'), machineGuard: text('guardTest'), safeToDeleteWhen: text('safeToDeleteWhen'), plant: { file, search, replace } };
  const problem = readPlants(JSON.stringify({ scars: [row] }))[0]?.problem;
  if (typeof problem === 'string') refuse(problem);

  const at = source.indexOf(search);
  if (at < 0) refuse(`search is not in ${file}`);
  if (source.lastIndexOf(search) !== at) refuse(`search is in ${file} more than once, so nobody can say which one the bug was`);
  if (search === replace) refuse('search and replace are the same, so there is no bug to put back');
  const planted = source.slice(0, at) + replace + source.slice(at + search.length);
  // With the bug back the fixed text is gone, or else the text of the bug is there. One of the two must tell them apart.
  const fixGoes = !planted.includes(search);
  if (!fixGoes && source.includes(replace)) refuse(`${file} holds both texts with the bug and without it: take more of the lines around it`);
  return { row, guard: scaffold(row, fixGoes) };
}

function scaffold({ id, title, machineGuard, plant: { file, search, replace } }: ScarRow, fixGoes: boolean): string {
  return `import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// A start: it only sees the text come and go. Call the code instead, in a way that fails with the bug in, before you count on it.
test(${JSON.stringify(`${id}: ${title}`)}, () => {
  const source = readFileSync(new URL(${JSON.stringify(posix.relative(posix.dirname(machineGuard), file))}, import.meta.url), 'utf8');
  assert.equal(source.includes(${JSON.stringify(fixGoes ? search : replace)}), ${String(fixGoes)}, 'the bug is back');
});
`;
}
