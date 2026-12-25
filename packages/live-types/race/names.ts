// Small trees where an edit changes what another file's error should say: node names.ts <program>, with Microsoft's compiler in MS.
// A name that is missing gets other words when a like one or a default export appears, and most errors of a script are only said when the
// config asks for them. Random edits of a real tree hardly ever make these. The exit is 1 when any answer differed.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compiler, errorsIn, live, needed } from './race.api.ts';
import { clear, removeIn, throwaway } from './throwaway.ts';

const [program = ''] = process.argv.slice(2), MS = needed('MS');
type Files = Readonly<Record<string, string | null>>;
interface Case { readonly name: string; readonly options?: Readonly<Record<string, boolean>>; readonly files: Files; readonly edits: readonly Files[] }

const NONE = 'export const w = 1;\n', LIKE = `${NONE}export const colours = 1;\n`;
const SCRIPT = { files: { 't.js': "import a from './o';\nuse(a.v);\n", 'o.ts': 'export default 3;\n' },
  edits: [{ 'o.ts': 'export const v = 1;\n' }, { 'o.ts': 'export default { v: 1 };\n' }] };
const CASES: readonly Case[] = [
  { name: 'a script nobody asked to check', options: { allowJs: true }, ...SCRIPT },
  { name: 'a script that is checked', options: { allowJs: true, checkJs: true }, ...SCRIPT },
  { name: 'a default export appears', files: { 'a.ts': "import { v } from './o';\nv;\n", 'o.ts': NONE },
    edits: [{ 'o.ts': 'export default 3;\n' }, { 'o.ts': NONE }, { 'o.ts': 'export const v = 1;\n' }] },
  { name: 'a like name appears', files: { 'a.ts': "import { colour } from './o';\ncolour;\n", 'o.ts': NONE }, edits: [{ 'o.ts': LIKE }, { 'o.ts': NONE }] },
  { name: 'by way of a barrel',
    files: { 'a.ts': "import { colour } from './b';\ncolour;\n", 'b.ts': "export * from './o';\n", 'o.ts': NONE },
    edits: [{ 'o.ts': LIKE }, { 'o.ts': NONE }] },
  { name: 'of a namespace',
    files: { 'a.ts': "import * as o from './o';\no.colour;\nexport type T = o.Colour;\n", 'o.ts': NONE },
    edits: [{ 'o.ts': LIKE }, { 'o.ts': 'export interface Colours { a: 1 }\n' }, { 'o.ts': NONE }] },
  { name: 'a named export where the default is wanted', files: { 'a.ts': "import v from './o';\nv;\n", 'o.ts': NONE },
    edits: [{ 'o.ts': 'export const v = 1;\n' }, { 'o.ts': NONE }, { 'o.ts': 'export default 1;\n' }] },
  { name: 'a like name that every file sees', files: { 'a.ts': 'export const a = colour;\n', 'g.d.ts': 'declare const w: number;\n' },
    edits: [{ 'g.d.ts': 'declare const colours: number;\n' }, { 'g.d.ts': 'declare const w: number;\n' }] },
  { name: 'a like property appears', files: { 'a.ts': "import { o } from './o';\no.colour;\n", 'o.ts': 'export const o = { w: 1 };\n' },
    edits: [{ 'o.ts': 'export const o = { colours: 1 };\n' }, { 'o.ts': 'export const o = { w: 1 };\n' }] },
  { name: 'a file goes and comes back', files: { 'a.ts': "import { v } from './o';\nv;\n", 'o.ts': NONE },
    edits: [{ 'o.ts': null }, { 'o.ts': 'export default 3;\n' }] },
];

async function differences({ name, options, files, edits }: Case): Promise<number> {
  const tree = throwaway('live-');
  const put = (some: Files): void => {
    for (const [file, text] of Object.entries(some)) if (text === null) removeIn(tree, file); else writeFileSync(join(tree, file), text);
  };
  const base = { noEmit: true, types: [], lib: ['es2022'], module: 'esnext', moduleResolution: 'bundler', strict: true, singleThreaded: true };
  put({ ...files, 'tsconfig.json': JSON.stringify({ compilerOptions: { ...base, ...options } }) });
  const checker = live(program, tree);
  let wrong = 0;
  try {
    await checker.line();
    await checker.errors();
    for (const [i, edit] of edits.entries()) {
      put(edit);
      await checker.ask(`edit ${Object.keys(edit).join(' ')}`);
      const ours = await checker.errors(), truth = errorsIn((await compiler(MS, tree)).out), same = ours.join('\n') === truth.join('\n');
      if (!same) wrong++;
      const both = same ? '' : `\n  ours:  ${ours.join('\n         ')}\n  truth: ${truth.join('\n         ')}`;
      process.stdout.write(`${same ? 'ok ' : 'BAD'} ${name}, edit ${i + 1}: ${truth.length} errors${both}\n`);
    }
  } finally {
    checker.quit();
    clear(tree);
  }
  return wrong;
}

let wrong = 0;
for (const one of CASES) wrong += await differences(one);
process.stdout.write(`${wrong} different of ${CASES.reduce((n, c) => n + c.edits.length, 0)} answers\n`);
process.exitCode = wrong ? 1 : 0;
