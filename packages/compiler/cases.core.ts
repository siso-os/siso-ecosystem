// A type-checking case in one file, written the way TypeScript writes its own: `// @option: value` sets an option, `// @filename: a.ts` starts a file.
export interface CaseFile { readonly path: string; readonly text: string }
export interface TypeCase {
  readonly options: ReadonlyMap<string, string>;
  readonly files: readonly CaseFile[];
  /** The error codes the case was written for, from `// @expect:`. Null when it does not say. */
  readonly expect: readonly string[] | null;
}

const DIRECTIVE = /^\/\/\s*@(\w+)\s*:\s*(.*?)\s*$/;
const SOURCE = /\.(?:[cm]?tsx?|jsx?)$/;

/** A path inside the case's own folder, or null for one that would leave it. */
function inside(path: string): string | null {
  const parts: string[] = [];
  for (const part of path.replaceAll('\\', '/').replace(/^[a-z]:/i, '').split('/')) {
    if (part === '' || part === '.') continue;
    if (part !== '..') parts.push(part);
    else if (parts.pop() === undefined) return null;
  }
  return parts.length === 0 ? null : parts.join('/');
}

export function caseOf(name: string, text: string): TypeCase {
  const options = new Map<string, string>();
  const files: { path: string; lines: string[] }[] = [{ path: name, lines: [] }];
  let expect: readonly string[] | null = null;
  for (const line of text.replaceAll('\r\n', '\n').split('\n')) {
    const [, key, value] = DIRECTIVE.exec(line) ?? [];
    if (key === undefined || value === undefined) {
      files.at(-1)?.lines.push(line);
      continue;
    }
    const option = key.toLowerCase();
    if (option === 'filename') files.push({ path: value, lines: [] });
    else if (option === 'expect') expect = value === 'none' ? [] : value.split(',').map((code) => code.trim());
    // Several values mean one run for each: the first will do here.
    else options.set(option, /^(?:lib|types|typeroots|rootdirs|modulesuffixes|customconditions)$/.test(option) ? value : (value.split(',')[0] ?? '').trim());
  }
  const [head, ...rest] = files;
  const spoken = head?.lines.some((line) => line.trim() !== '' && !line.trim().startsWith('//')) ?? false;
  const kept = rest.length === 0 || spoken ? files : rest;
  return {
    options, expect,
    files: kept.flatMap(({ path, lines }) => {
      const at = inside(path);
      return at === null ? [] : [{ path: at, text: lines.join('\n') }];
    }),
  };
}

/** What to say to `tsc` for this case, options first, so that one can be taken away when the compiler does not know it. */
export function argumentsFor({ options, files }: TypeCase): { readonly flags: ReadonlyMap<string, string>; readonly roots: readonly string[] } {
  const config = files.find(({ path }) => /(?:^|\/)tsconfig\.json$/.test(path));
  if (config !== undefined) return { flags: new Map([['project', config.path]]), roots: [] };
  const flags = new Map([...options].filter(([, value]) => value !== '' && !/^[*-]/.test(value)));
  const js = options.get('allowjs') === 'true' || options.get('checkjs') === 'true';
  const roots = files.map(({ path }) => path).filter((path) => SOURCE.test(path) && (js || !/\.jsx?$/.test(path)) && !/(?:^|\/)node_modules\//.test(path));
  return { flags, roots };
}

/** The options a compiler refuses to hear of, by the names in its complaints. */
export function refusedOptions(output: string): readonly string[] {
  return output.split('\n').filter((line) => /^error TS\d+:/.test(line))
    .flatMap((line) => [...line.matchAll(/'(?:--)?(\w+)(?:=[^']*)?'/g)].map((found) => (found[1] ?? '').toLowerCase()));
}

export interface Said { readonly code: number | null; readonly text: string }
export type Agreement = 'same' | 'another order' | 'false green' | 'false red' | 'other lines' | 'stopped';

/** The codes in a compiler's output, each once. */
export const codesIn = (text: string): readonly string[] => [...new Set([...text.matchAll(/\berror (TS\d+):/g)].map((found) => found[1] ?? ''))].toSorted();

/** Holds one checker's answer against the referee's. A checker that says fine where there is an error is the one thing that may never happen. */
export function agree(referee: Said, other: Said): Agreement {
  if (other.code === null || other.code > 5) return 'stopped';
  if (referee.code === other.code && referee.text === other.text) return 'same';
  if (referee.code !== 0 && other.code === 0) return 'false green';
  if (referee.code === 0 && other.code !== 0) return 'false red';
  const sorted = (text: string): string => text.split('\n').toSorted().join('\n');
  return referee.code === other.code && sorted(referee.text) === sorted(other.text) ? 'another order' : 'other lines';
}
