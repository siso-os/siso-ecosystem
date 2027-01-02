// Consult the vault and hot registries before appending a proposal. Reopening a dead end requires evidence.
import { parseTrial } from '../../radar/trial.api.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadCold } from './cold.ts';
import { loadHot, RADAR } from './hot.ts';
import { isObj, objs, parseJsonText, readJson, str, type Json } from './parse.ts';
import { head, norm, type KbRecord } from './record.ts';
import { writeFileWhole } from '../../contract/contract.api.ts';

export interface Proposal {
  readonly id: string; readonly title: string; readonly claim: string; readonly falsifier: string;
  readonly category: string; readonly bottleneck: string | null; readonly trial?: unknown;
}
export type ProposeResult =
  | { readonly ok: true; readonly entry: Json; readonly file: string; readonly reopened: readonly string[] }
  | { readonly ok: false; readonly code: 1 | 2; readonly reasons: readonly string[]; readonly hits: readonly KbRecord[] };

const refuse = (code: 1 | 2, reasons: string[], hits: KbRecord[] = []): ProposeResult => ({ ok: false, code, reasons, hits });
const regex = (p: string): RegExp | null => {
  try { return new RegExp(p, 'iu'); } catch { return null; }
};

/** A repo path, vault:path (each optionally #id, which must occur in the file), or an http(s) URL. */
export function resolveEvidence(ref: string, repo: string, vault: string): boolean {
  if (/^https?:\/\/\S+$/.test(ref)) return true;
  const [path = '', id] = ref.replace(/^vault:/, '').split('#');
  const file = join(ref.startsWith('vault:') ? vault : repo, path);
  return Boolean(path) && existsSync(file) && (id === undefined || (id.length > 0 && readFileSync(file, 'utf8').includes(id)));
}

function validate(p: Proposal, repo: string): string[] {
  const dims = objs((readJson(join(repo, 'STACK-DECISIONS.json')) as Json | null)?.['dimensions']).map((d) => str(d['id']));
  const floors = objs((readJson(join(repo, 'packages/radar/floors.json')) as Json | null)?.['bottlenecks']).map((b) => str(b['id']));
  return [
    ...(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(p.id) ? [] : [`--id "${p.id}" must be kebab-case`]),
    ...(['title', 'claim', 'falsifier'] as const).filter((k) => !p[k].trim()).map((k) => `--${k} is required`),
    ...(dims.includes(p.category) ? [] : [`--category "${p.category}" is not a STACK-DECISIONS.json dimension (${dims.join(', ') || 'none found'})`]),
    ...(p.bottleneck === null || floors.includes(p.bottleneck) ? [] : [`--bottleneck "${p.bottleneck}" is not in packages/radar/floors.json`]),
  ];
}

export function propose(p: Proposal, repo: string, vault: string, reopenEvidence: string | null): ProposeResult {
  const invalid = validate(p, repo);
  if (invalid.length) return refuse(2, invalid);
  const records = [...loadHot(repo).records, ...loadCold(vault)];
  let experiment: ReturnType<typeof parseTrial> | undefined;
  if (p.trial !== undefined) {
    if (!isObj(p.trial)) return refuse(2, ['--trial expects a JSON object with repo and trial']);
    try { experiment = parseTrial(p.trial['repo'], p.trial['trial']); } catch (e) { return refuse(2, [String(e)]); }
  }
  const draft = (note: string): Json => ({
    id: p.id, name: p.title, dimension: p.category, bottleneck: p.bottleneck,
    status: 'CANDIDATE', grade: 'UNVERIFIED', receipt: null, falsifier: p.falsifier, note, ...experiment,
  });
  const plain = norm(`${p.id} ${p.title} ${p.claim} ${experiment?.repo ?? ''}`);
  const dead = records.filter((r) => r.section === 'dead');
  const retired = (entry: Json): KbRecord[] => dead.filter((r) => r.ref.startsWith('corpus/RETIRED-CLAIMS.json#')
    && (r.handles.includes(norm(p.id)) || (r.pattern !== null && regex(r.pattern)?.test(JSON.stringify(entry, null, 2)) === true)));
  const hard = retired(draft(p.claim));
  if (hard.length) {
    const msgs = hard.map((r) => `re-words retired claim ${r.ref}: overturn it with a new MEASURED receipt and remove it first (checkRadar fails otherwise)`);
    return refuse(1, msgs, hard);
  }
  const soft = dead.filter((r) => r.handles.some((h) => plain.includes(h)) || (r.pattern !== null && regex(r.pattern)?.test(`${p.title} ${p.claim}`) === true));
  if (soft.length && reopenEvidence === null) return refuse(1, soft.map((r) => `names dead end ${r.ref} (${r.status}): reopen needs ${r.reopen}`), soft);
  if (soft.length && reopenEvidence !== null && !resolveEvidence(reopenEvidence, repo, vault)) {
    return refuse(1, [`--reopen-evidence ${reopenEvidence} does not resolve to a file (and #id in it) or an http(s) URL`], soft);
  }
  const dupes = records.filter(r => r.ref === `${RADAR}#${p.id}` || (['adopted', 'radar'].includes(r.section) && norm(head(r.title)) === norm(head(p.title))));
  if (dupes.length) return refuse(1, dupes.map((r) => `already tracked as ${r.ref} (${r.status}): ${r.title}`), dupes);

  const reopened = soft.map((r) => r.ref);
  const entry = draft(reopened.length ? `${p.claim} Reopens ${reopened.join(', ')} on ${reopenEvidence ?? ''}.` : p.claim);
  const late = retired(entry);
  if (late.length) return refuse(1, late.map((r) => `the entry re-words retired claim ${r.ref}`), late);
  const file = join(repo, RADAR);
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const doc = parseJsonText(text);
  if (!isObj(doc) || !Array.isArray(doc['candidates']) || `${JSON.stringify(doc, null, 2)}\n` !== text) {
    return refuse(2, [`${RADAR} is missing or not canonical 2-space JSON: a rewrite would change more than the new entry`]);
  }
  const next = `${JSON.stringify({ ...doc, candidates: [...doc['candidates'], entry] }, null, 2)}\n`;
  const back = parseJsonText(next);
  const kept = isObj(back) && Array.isArray(back['candidates'])
    && JSON.stringify({ ...back, candidates: back['candidates'].slice(0, -1) }) === JSON.stringify(doc)
    && JSON.stringify(back['candidates'].at(-1)) === JSON.stringify(entry);
  if (!kept) return refuse(2, ['the rewritten registry did not round-trip to the old rows plus the new one: nothing written']);
  writeFileWhole(file, next);
  return { ok: true, entry, file, reopened };
}
