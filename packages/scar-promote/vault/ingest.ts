// siso vault ingest / init: an audit's findings become scar stubs, so no finding is dropped. A stub has `guard: null`
// and named-but-absent fixtures; checkVault counts it UNENFORCED until a guard plus bad/good fixtures are added.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, readJsonFile, readJsonOrNull, textOf } from '../../contract/contract.api.ts';

export interface AuditFinding { readonly id: string; readonly rule: string; readonly bugClass: string; readonly path: string; readonly message: string }
export interface IngestResult { readonly written: readonly string[]; readonly skipped: readonly string[] }

const IDEAS_TEMPLATE = `# Immortal ideas

Each idea is one bullet that ends in \`-> check: <signal|scar|flow id>\` or \`-> UNENFORCED (<owner>)\`.
\`siso-vault check\` fails when more than 10% are UNENFORCED, so ideas turn into checks over time.
`;

/** Parses an audit document `{findings: [{id, rule, bugClass, path, message}]}`; throws on a malformed one. */
export function parseAudit(doc: unknown): AuditFinding[] {
  const list = isRecord(doc) ? doc['findings'] : undefined;
  if (!Array.isArray(list)) throw new Error('audit: expected {findings: [...]}');
  return list.map((f: unknown, i: number): AuditFinding => {
    if (!isRecord(f)) throw new Error(`audit: finding ${i} is not an object`);
    const [id, rule, bugClass, path, message] = ['id', 'rule', 'bugClass', 'path', 'message'].map((k) => textOf(f[k]));
    if (!id || !bugClass) throw new Error(`audit: finding ${i} needs an id and a bugClass`);
    return { id, rule: rule ?? '', bugClass, path: path ?? '', message: message ?? '' };
  });
}

/** Creates specs/VAULT.json, specs/IMMORTAL-IDEAS.md and specs/scars/ where missing; never overwrites. */
export function initVault(repoRoot: string): string[] {
  const specs = join(repoRoot, 'specs');
  mkdirSync(join(specs, 'scars'), { recursive: true });
  const created: string[] = [];
  const files: [string, string][] = [
    ['VAULT.json', `${JSON.stringify({ schema: 'siso.vault/1', items: [] }, null, 2)}\n`],
    ['IMMORTAL-IDEAS.md', IDEAS_TEMPLATE],
  ];
  for (const [name, body] of files) {
    if (existsSync(join(specs, name))) continue;
    writeFileSync(join(specs, name), body);
    created.push(`specs/${name}`);
  }
  return created;
}

const incidentOf = (path: string): string => {
  const doc = readJsonOrNull(path);
  return isRecord(doc) ? textOf(doc['incident']) : '';
};

/** Writes one SCAR-<n>.json stub per finding not already ingested (matched on `incident`), numbering after the highest. */
export function ingestAudit(repoRoot: string, auditPath: string): IngestResult {
  const findings = parseAudit(readJsonFile(auditPath));
  const dir = join(repoRoot, 'specs', 'scars');
  mkdirSync(dir, { recursive: true });
  const existing = readdirSync(dir).filter((f) => /^SCAR-\d+\.json$/.test(f)).toSorted();
  const seen = new Set(existing.map((f) => incidentOf(join(dir, f))));
  let next = existing.reduce((max, f) => Math.max(max, Number(/\d+/.exec(f)?.[0] ?? 0)), 0);
  const written: string[] = [];
  const skipped: string[] = [];
  for (const f of findings) {
    if (seen.has(f.id)) {
      skipped.push(f.id);
      continue;
    }
    seen.add(f.id);
    next++;
    const id = `SCAR-${next}`;
    const scar = {
      id, title: f.message, incident: f.id, source: f.id, bugClass: f.bugClass, rule: f.rule, path: f.path,
      guard: null, repro: `scars/${id}/bad.*`, clean: `scars/${id}/good.*`, safeToDeleteWhen: null, promoted: null,
    };
    writeFileSync(join(dir, `${id}.json`), `${JSON.stringify(scar, null, 2)}\n`);
    written.push(`specs/scars/${id}.json`);
  }
  return { written, skipped };
}

