// A shadow parser reads the server's words a second time: the screen looks for "rate limit" in a message although the server already
// said which kind it was. The two drift apart at the next change of wording. Two shapes are found, in code only, never in comments:
//   guesses    a match on the text of an error: `error.message.includes('…')`, `/…/.test(err.message)`
//   redeclares a file that is no owner spells out several kinds of the catalog, so a new kind is missing there and nobody is told
import { blank, lexJs, lineAt, lineStarts } from '../../scan/scan.api.ts';
import type { AlertKind, BoundaryFinding } from './remedies.ts';

export interface SourceText { readonly path: string; readonly text: string }
export interface ShadowOptions {
  /** The files that may read raw errors and name the kinds: the parser at the boundary, the catalog and the one resolver. */
  readonly owners: readonly string[];
  /** This many different kinds as string literals in one file make it a second list (3). */
  readonly redeclareAt?: number;
}

const TEXT_OF_ERROR = String.raw`\b(?:\w*(?:err|error|alert|failure|exception)|e|ex|cause|reason)\??\.(?:message|detail|statusText|stack)\b`;
const LOWERED = String.raw`(?:\??\.(?:toLowerCase|toUpperCase|trim)\(\))*`;
const GUESSES: readonly RegExp[] = [
  new RegExp(String.raw`${TEXT_OF_ERROR}${LOWERED}\??\.(?:includes|startsWith|endsWith|indexOf|match|search)\(`, 'gi'),
  new RegExp(String.raw`\.(?:test|exec)\(\s*(?:String\(\s*)?${TEXT_OF_ERROR}`, 'gi'),
  new RegExp(String.raw`${TEXT_OF_ERROR}${LOWERED}\s*={2,3}\s*['"\x60]`, 'gi'),
];

function withoutComments(text: string, jsx: boolean): string {
  const { comments } = lexJs(text, jsx);
  let out = '', from = 0;
  for (let i = 0; i + 1 < comments.length; i += 2) {
    const start = comments[i] ?? 0, end = comments[i + 1] ?? start;
    out += text.slice(from, start) + blank(text.slice(start, end));
    from = end;
  }
  return out + text.slice(from);
}

/** Files that work out an alert kind for themselves. An empty file list or catalog is a finding: nothing would be checked. */
export function checkNoShadowParsers(files: readonly SourceText[], catalog: readonly Pick<AlertKind, 'kind'>[], options: ShadowOptions): BoundaryFinding[] {
  if (files.length === 0 || catalog.length === 0) return [{ rule: 'empty', where: 'files', message: 'no files or no alert kinds: nothing was checked' }];
  const paths = new Set(files.map((f) => f.path)), owners = new Set(options.owners), many = options.redeclareAt ?? 3;
  const out: BoundaryFinding[] = options.owners.filter((o) => !paths.has(o))
    .map((o) => ({ rule: 'catalog', where: o, message: 'this owner is not among the files: the name is old or wrong' }));
  for (const { path, text } of files) {
    if (owners.has(path)) continue;
    const code = withoutComments(text, /\.[jt]sx$/.test(path)), starts = lineStarts(code);
    const at = new Set(GUESSES.flatMap((re) => [...code.matchAll(re)].map((m) => lineAt(starts, m.index))));
    for (const line of [...at].toSorted((a, b) => a - b)) {
      out.push({ rule: 'shadow-parser', where: `${path}:${line}`, message: 'reads the text of an error to learn its kind: use the kind the server sent' });
    }
    const named = catalog.map((c) => c.kind).filter((k) => [`'${k}'`, `"${k}"`, `\`${k}\``].some((q) => code.includes(q)));
    if (named.length >= many) {
      out.push({ rule: 'shadow-parser', where: path, message: `spells out ${named.length} kinds (${named.slice(0, 3).join(', ')}): import the catalog` });
    }
  }
  return out;
}
