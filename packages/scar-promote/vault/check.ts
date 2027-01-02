// siso vault check: the Immortal Vault (`specs/`) holds only black-box material, and nothing in it may rot as prose.
//   vault/index            specs/VAULT.json missing, or an item without {kind, runner, source}
//   vault/idea-untagged    an IMMORTAL-IDEAS.md bullet that ends in neither `-> check: <id>` nor `-> UNENFORCED (<owner>)`
//   vault/unenforced-ratio UNENFORCED ideas + guardless scar stubs over `maxUnenforcedRatio` (default 10%) of all items
//   vault/scar-shape       a SCAR-*.json without id / bugClass, or not JSON
//   vault/scar-unenforced  (info) a scar with `guard: null` (an ingested stub): counted UNENFORCED until guarded
//   vault/scar-fixture     a guarded scar whose `repro` (bad.*) or `clean` (good.*) fixture is not on disk
//   vault/obligation       an OPEN P0/P1 in .beads/issues.jsonl with no owner or no check
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isRecord, parseJson, readJsonOrNull, textOf } from '../../contract/contract.api.ts';

/** `info` findings (a guardless stub) only count toward the UNENFORCED ratio; any `error` fails the vault. */
export interface VaultFinding { readonly rule: string; readonly path: string; readonly message: string; readonly severity?: 'info' }
export interface VaultStats {
  readonly items: number; readonly ideas: number; readonly ideasUnenforced: number; readonly scars: number
  readonly scarsUnenforced: number; readonly unenforcedRatio: number; readonly obligationsOpen: number; readonly obligationsClosed: number
}
export interface VaultReport { readonly ok: boolean; readonly findings: readonly VaultFinding[]; readonly stats: VaultStats }
export interface VaultOptions { readonly maxUnenforcedRatio?: number }

export const MAX_UNENFORCED_RATIO = 0.1;
const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+(.*\S)\s*$/;
const CHECK_TAG = /(?:->|→)\s*check:\s*[\w.:/-]+\s*$/;
const UNENFORCED_TAG = /(?:->|→)\s*UNENFORCED\s*\(\s*[^()\s][^()]*\)\s*$/;

/** Parses IMMORTAL-IDEAS.md: every bullet is an idea; returns the tag each one carries. */
export function parseIdeas(text: string): { line: number; text: string; tag: 'check' | 'unenforced' | 'untagged' }[] {
  const out: { line: number; text: string; tag: 'check' | 'unenforced' | 'untagged' }[] = [];
  let fenced = false;
  for (const [i, raw] of text.split('\n').entries()) {
    if (/^\s*(?:```|~~~)/.test(raw)) fenced = !fenced;
    const m = fenced ? null : BULLET.exec(raw);
    if (m === null) continue;
    const body = m[1] ?? '';
    out.push({ line: i + 1, text: body, tag: CHECK_TAG.test(body) ? 'check' : UNENFORCED_TAG.test(body) ? 'unenforced' : 'untagged' });
  }
  return out;
}

/** True when `rel` (relative to specs/) names a file on disk; a `.*` suffix matches any extension. */
export function fixtureExists(specsDir: string, rel: string): boolean {
  if (!rel.endsWith('.*')) return existsSync(join(specsDir, rel));
  const dir = join(specsDir, dirname(rel));
  const stem = basename(rel).slice(0, -1);
  return existsSync(dir) && readdirSync(dir).some((f) => f.startsWith(stem) && f.length > stem.length);
}

const FIXTURE_KEYS: readonly (readonly [string, string])[] = [['repro', 'bad.'], ['clean', 'good.']];
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

function checkIndex(specs: string, findings: VaultFinding[]): number {
  const path = 'specs/VAULT.json';
  const doc = readJsonOrNull(join(specs, 'VAULT.json'));
  const items = isRecord(doc) ? doc['items'] : undefined;
  if (!Array.isArray(items)) {
    findings.push({ rule: 'vault/index', path, message: 'missing or not {items: [...]}: run `siso-vault init`' });
    return 0;
  }
  for (const [i, it] of items.entries()) {
    const lacking = ['kind', 'runner', 'source'].filter((k) => str(isRecord(it) ? it[k] : undefined) === null);
    if (lacking.length > 0) findings.push({ rule: 'vault/index', path, message: `item ${i} lacks ${lacking.join(', ')}` });
  }
  return items.length;
}

function checkScars(specs: string, findings: VaultFinding[]): { scars: number; unenforced: number } {
  const dir = join(specs, 'scars');
  if (!existsSync(dir)) return { scars: 0, unenforced: 0 };
  let scars = 0;
  let unenforced = 0;
  for (const name of readdirSync(dir).filter((f) => /^SCAR-[\w-]+\.json$/.test(f)).toSorted()) {
    const path = `specs/scars/${name}`;
    scars++;
    const doc = readJsonOrNull(join(dir, name));
    if (!isRecord(doc) || str(doc['id']) === null || str(doc['bugClass']) === null) {
      findings.push({ rule: 'vault/scar-shape', path, message: 'needs JSON with a string id and bugClass' });
      continue;
    }
    if (str(doc['guard']) === null) {
      unenforced++;
      findings.push({ rule: 'vault/scar-unenforced', path, severity: 'info', message: `${textOf(doc['id'])} has no guard: UNENFORCED` });
      continue;
    }
    for (const [key, prefix] of FIXTURE_KEYS) {
      const rel = str(doc[key]);
      if (rel === null || !basename(rel).startsWith(prefix) || !fixtureExists(specs, rel)) {
        findings.push({ rule: 'vault/scar-fixture', path, message: `${key} fixture (${prefix}*) ${rel === null ? 'is not named' : `${rel} is not on disk`}` });
      }
    }
  }
  return { scars, unenforced };
}

const priorityOf = (v: unknown): number | null => {
  const m = /^P?([0-4])$/i.exec(textOf(v));
  return m === null ? null : Number(m[1]);
};

function checkObligations(repo: string, findings: VaultFinding[]): { open: number; closed: number } {
  const file = join(repo, '.beads', 'issues.jsonl');
  if (!existsSync(file)) return { open: 0, closed: 0 };
  let open = 0;
  let closed = 0;
  for (const [i, line] of readFileSync(file, 'utf8').split('\n').entries()) {
    if (line.trim() === '') continue;
    let doc: unknown;
    try {
      doc = parseJson(line);
    } catch (error) {
      findings.push({ rule: 'vault/obligation', path: `.beads/issues.jsonl:${i + 1}`, message: `not JSON: ${String(error)}` });
      continue;
    }
    if (!isRecord(doc)) continue;
    if (textOf(doc['status']).toLowerCase() === 'closed') {
      closed++;
      continue;
    }
    open++;
    const p = priorityOf(doc['priority']);
    if (p === null || p > 1) continue;
    const lacking = [str(doc['owner']) ?? str(doc['assignee']) ? '' : 'owner', str(doc['check']) ? '' : 'check'].filter(Boolean);
    if (lacking.length > 0) {
      const id = textOf(doc['id'], `line ${i + 1}`);
      findings.push({ rule: 'vault/obligation', path: `.beads/issues.jsonl:${i + 1}`, message: `open P${p} ${id} lacks ${lacking.join(' and ')}` });
    }
  }
  return { open, closed };
}

/** Validates `<repoRoot>/specs/`; ok only when no finding fails it. */
export function checkVault(repoRoot: string, options: VaultOptions = {}): VaultReport {
  const max = options.maxUnenforcedRatio ?? MAX_UNENFORCED_RATIO;
  const specs = join(repoRoot, 'specs');
  const findings: VaultFinding[] = [];
  const items = checkIndex(specs, findings);
  const ideasPath = join(specs, 'IMMORTAL-IDEAS.md');
  const ideas = existsSync(ideasPath) ? parseIdeas(readFileSync(ideasPath, 'utf8')) : [];
  if (!existsSync(ideasPath)) findings.push({ rule: 'vault/index', path: 'specs/IMMORTAL-IDEAS.md', message: 'missing' });
  for (const idea of ideas.filter((x) => x.tag === 'untagged')) {
    findings.push({ rule: 'vault/idea-untagged', path: `specs/IMMORTAL-IDEAS.md:${idea.line}`,
      message: 'end the idea with `-> check: <id>` or `-> UNENFORCED (<owner>)`' });
  }
  const ideasUnenforced = ideas.filter((x) => x.tag !== 'check').length;
  const { scars, unenforced: scarsUnenforced } = checkScars(specs, findings);
  const total = ideas.length + scars;
  const unenforcedRatio = total === 0 ? 0 : Math.round(((ideasUnenforced + scarsUnenforced) / total) * 10_000) / 10_000;
  if (unenforcedRatio > max) {
    findings.push({ rule: 'vault/unenforced-ratio', path: 'specs/',
      message: `${ideasUnenforced + scarsUnenforced}/${total} items UNENFORCED (${(unenforcedRatio * 100).toFixed(1)}% > ${max * 100}%)` });
  }
  const { open, closed } = checkObligations(repoRoot, findings);
  const stats = { items, ideas: ideas.length, ideasUnenforced, scars, scarsUnenforced, unenforcedRatio, obligationsOpen: open,
    obligationsClosed: closed };
  return { ok: findings.every((f) => f.severity === 'info'), findings, stats };
}
