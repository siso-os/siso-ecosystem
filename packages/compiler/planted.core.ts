// Ways to break a program that already checks, one at a time: what a tired person or a hurried agent does. The checker must notice each.
export interface Planted { readonly kind: string; readonly path: string; readonly text: string }
type Edit = (text: string) => string;

const first = (text: string, find: RegExp, to: (found: RegExpExecArray) => string): string => {
  const found = find.exec(text);
  return found === null ? text : text.slice(0, found.index) + to(found) + text.slice(found.index + found[0].length);
};

export const EDITS: Readonly<Record<string, Edit>> = {
  'a string where a number goes': (text) => `${text}\nexport const planted: number = 'a';\n`,
  'an exported function renamed': (text) => first(text, /export function (\w+)/, (found) => `export function ${found[1]}Planted`),
  'the word export taken away': (text) => first(text, /export (?=const |function |class |interface |type )/, () => ''),
  'another return type': (text) => first(text, /\): (string|boolean|number) \{/, (found) => `): ${found[1] === 'string' ? 'number' : 'string'} {`),
  'one more parameter': (text) => first(text, /export function \w+\((?=\w)/, (found) => `${found[0]}planted: symbol, `),
  'a local nobody uses': (text) => `${text}\nfunction plantedAndForgotten(): void { return undefined; }\n`,
  'an import of nothing': (text) => `import { planted } from './planted-nowhere.ts';\n${text}\nexport { planted };\n`,
  'a property that is not there': (text) => `${text}\nexport const planted = [1, 2].size;\n`,
  'a member taken out of an interface': (text) => first(text, /(export interface \w+ \{\n)\s+readonly \w+: [^\n]+\n/, (found) => found[1] ?? ''),
  'a parameter with no type': (text) => `${text}\nexport const planted = (value) => value;\n`,
  'a possible undefined used at once': (text) => `${text}\nexport const planted = 'a'.split(',')[0].length;\n`,
  'a case left out of a switch': (text) => `${text}\nexport function planted(kind: 'a' | 'b'): string { switch (kind) { case 'a': return 'a'; default: { const never: never = kind; return never; } } }\n`,
};

/** `count` edits, spread evenly over the files and taking the kinds in turn. The same files give the same edits. */
export function plant(files: readonly { readonly path: string; readonly text: string }[], count: number): readonly Planted[] {
  const kinds = Object.entries(EDITS);
  const out: Planted[] = [];
  for (let n = 0; n < count; n += 1) {
    const [kind, edit] = kinds[n % kinds.length] ?? ['', (text: string) => text];
    const from = Math.floor(n * files.length / count);
    // Not every file has something of this kind to break, so look on from here until one does.
    for (let step = 0; step < files.length; step += 1) {
      const file = files[(from + step) % files.length];
      if (file === undefined) break;
      const text = edit(file.text);
      if (text === file.text) continue;
      out.push({ kind, path: file.path, text });
      break;
    }
  }
  return out;
}
