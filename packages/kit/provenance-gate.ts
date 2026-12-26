// Release audience gate: decides whether a rendered tree may go to a public or a private audience.
// Pure: the caller reads the files and the ledger. Partner ancestry always beats a looser hand-written tag.
import { isRecord, parseStrictJson } from '../contract/contract.api.ts';

export type ProvenanceClass = 'public-clean' | 'client-derived' | 'internal-ops';
export interface PartnerPair { readonly ours: string; readonly theirs: string }
export interface PartnerLedger {
  readonly uniquePairs: readonly PartnerPair[];
  readonly duplicateCount: number;
  /** Our paths that came from a partner tree. */
  readonly derivedPaths: ReadonlySet<string>;
}

/** One spelling per path, so `./src/a.ts` and `src\a.ts` cannot dodge a tag on `src/a.ts`. */
const pathKey = (path: string): string => path.replaceAll('\\', '/').split('/').filter((p) => p !== '' && p !== '.').join('/');

/** Parse the JSONL ledger. A line that cannot be read throws: a skipped line would hide a partner-derived file. */
export function parsePartnerLedger(jsonlText: string): PartnerLedger {
  const pairs = new Map<string, PartnerPair>();
  let duplicateCount = 0;
  for (const [i, line] of jsonlText.split(/\r?\n/).entries()) {
    if (line.trim() === '') continue;
    const parsed = parseStrictJson(line);
    if (!parsed.ok) throw new Error(`partner ledger line ${i + 1}: not valid JSON`);
    const row = parsed.value;
    const ours = isRecord(row) ? row['ours'] : undefined, theirs = isRecord(row) ? row['theirs'] : undefined;
    if (typeof ours !== 'string' || pathKey(ours) === '' || typeof theirs !== 'string' || theirs.trim() === '') {
      throw new Error(`partner ledger line ${i + 1}: needs non-empty "ours" and "theirs"`);
    }
    const key = JSON.stringify([ours, theirs]);
    if (pairs.has(key)) duplicateCount++;
    else pairs.set(key, { ours, theirs });
  }
  const uniquePairs = [...pairs.values()];
  return { uniquePairs, duplicateCount, derivedPaths: new Set(uniquePairs.map((p) => pathKey(p.ours))) };
}

export type ReleaseCode =
  | 'UNCLASSIFIED_FILE'
  | 'CLIENT_DERIVED_IN_PUBLIC' | 'INTERNAL_OPS_IN_PUBLIC' | 'BRAND_LEAK' | 'ALIAS_SCOPE_COLLISION' | 'MISSING_LICENSE' | 'DIRECTIVE_STRIPPED';
export interface ReleaseFinding { readonly code: ReleaseCode; readonly path: string; readonly message: string }
export interface ReleaseFile { readonly path: string; readonly content: string; readonly preRenderContent?: string }
export interface ReleaseInput {
  readonly audience: 'public' | 'private';
  readonly files: readonly ReleaseFile[];
  readonly provenanceMap?: Readonly<Record<string, ProvenanceClass>>;
  /** Require an explicit map entry for every file, for either audience and regardless of partner sign-off. */
  readonly strictUnclassified?: boolean;
  readonly partnerDerivedPaths?: ReadonlySet<string>;
  /** Matched in any letter case, anywhere in the path or content. */
  readonly brandWords?: readonly string[];
  /** Exempts a whole file (`path`), a word everywhere (`word`), or one word in one file (`path:word`). */
  readonly brandAllowList?: ReadonlySet<string>;
  /** Scopes that must not survive rendering: with one present, mapping the output back would be ambiguous. */
  readonly aliasScopes?: readonly string[];
  readonly requiredLicenses?: readonly string[];
  /** Turns CLIENT_DERIVED_IN_PUBLIC into a warning. It exempts nothing else. */
  readonly ownerPublicSignOff?: boolean;
}
export interface ReleaseVerdict {
  readonly ok: boolean;
  readonly findings: readonly ReleaseFinding[];
  readonly warnings: readonly string[];
  readonly classes: ReadonlyMap<string, ProvenanceClass>;
}

/** `/// <reference` directives counted by attribute (types, path, lib): rendering may rename a value, not drop a line. */
function directiveCounts(text: string): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const m of text.matchAll(/^\uFEFF?[ \t]*\/\/\/[ \t]*<reference\s+([\w-]+)[^\r\n]*\/>/gm)) {
    const kind = m[1] ?? '';
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return counts;
}

/** An empty token would match every file, so it is a configuration error. */
function tokens(name: string, list: readonly string[] | undefined): readonly string[] {
  const out = list ?? [];
  if (out.some((t) => t.trim() === '')) throw new Error(`${name} holds an empty entry`);
  return out;
}

const CLASSES: ReadonlySet<string> = new Set<ProvenanceClass>(['public-clean', 'client-derived', 'internal-ops']);

export function evaluateReleaseAudience(input: ReleaseInput): ReleaseVerdict {
  const findings: ReleaseFinding[] = [], warnings: string[] = [];
  const report = (code: ReleaseCode, path: string, message: string): void => { findings.push({ code, path, message }); };
  const isPrivate = input.audience === 'private'; // anything else gets the stricter public rules
  const derived = new Set([...input.partnerDerivedPaths ?? []].map(pathKey));
  const tags = new Map(Object.entries(input.provenanceMap ?? {}).map(([path, tag]) => [pathKey(path), tag]));
  const allow = input.brandAllowList ?? new Set<string>();
  const brands = tokens('brandWords', input.brandWords), scopes = tokens('aliasScopes', input.aliasScopes);
  const classes = new Map<string, ProvenanceClass>();

  const checkPublic = (file: ReleaseFile, key: string, kind: ProvenanceClass | undefined): void => {
    if (kind === 'internal-ops') report('INTERNAL_OPS_IN_PUBLIC', file.path, 'internal operations file in a public release');
    if (kind === 'client-derived') {
      if (input.ownerPublicSignOff === true) warnings.push(`${file.path}: client-derived, released on the owner's sign-off`);
      else report('CLIENT_DERIVED_IN_PUBLIC', file.path, 'client-derived file in a public release');
    }
    const haystack = `${file.path}\n${file.content}`.toLowerCase();
    for (const word of brands) {
      const exempt = allow.has(word) || [file.path, key].some((p) => allow.has(p) || allow.has(`${p}:${word}`));
      if (!exempt && haystack.includes(word.toLowerCase())) report('BRAND_LEAK', file.path, `brand word "${word}" is present`);
    }
  };

  for (const file of input.files) {
    const key = pathKey(file.path), tag = tags.get(key);
    // A misspelt tag gets the strictest class. An absent tag needs a decision before a strict release.
    let kind = tag !== undefined && !CLASSES.has(tag) ? 'internal-ops' : tag;
    if (tag === undefined && input.strictUnclassified === true) {
      report('UNCLASSIFIED_FILE', file.path, `${file.path}:1 has no provenance tag. `
        + `Fix: classify "${key}" in provenanceMap as public-clean, client-derived or internal-ops.`);
    } else if (tag === undefined && !derived.has(key)) {
      kind = 'public-clean';
      if (!isPrivate) warnings.push(`${file.path}: no provenance tag, treated as public-clean`);
    }
    if (derived.has(key)) kind = 'client-derived';
    if (kind !== undefined) classes.set(file.path, kind);
    if (!isPrivate) checkPublic(file, key, kind);
    for (const scope of scopes) {
      if (file.content.includes(scope)) report('ALIAS_SCOPE_COLLISION', file.path, `alias scope "${scope}" is in the rendered output`);
    }
    if (file.preRenderContent !== undefined) {
      const after = directiveCounts(file.content);
      for (const [attribute, count] of directiveCounts(file.preRenderContent)) {
        const kept = after.get(attribute) ?? 0;
        if (kept < count) report('DIRECTIVE_STRIPPED', file.path, `${count - kept} "/// <reference ${attribute}" directive(s) lost in rendering`);
      }
    }
  }
  for (const license of input.requiredLicenses ?? []) {
    const present = input.files.some((f) => pathKey(f.path) === pathKey(license) && f.content.trim() !== '');
    if (!present) report('MISSING_LICENSE', license, 'required license file is absent or empty');
  }
  return { ok: findings.length === 0, findings, warnings, classes };
}

export type RatchetVerdict = { readonly ok: true } | { readonly ok: false; readonly code: 'BRAND_ALLOW_GREW'; readonly message: string };

/** The brand allow list may only shrink. A count that is not a whole number fails too. */
export function checkBrandAllowRatchet(previousCount: number, currentCount: number): RatchetVerdict {
  const counted = [previousCount, currentCount].every((n) => Number.isSafeInteger(n) && n >= 0);
  if (counted && currentCount <= previousCount) return { ok: true };
  return { ok: false, code: 'BRAND_ALLOW_GREW', message: `brand allow list went from ${previousCount} to ${currentCount}: it may only shrink` };
}
