// siso promote-gate admission: deterministic checks a client rule/gate/scar must pass before it is promoted into the kit.
//   promote/license      a non-fixture code file without an MIT header (SPDX-License-Identifier: MIT), or a non-MIT LICENSE
//   promote/private      a home path, an email address, a secret shape, or a denylisted private term, in any file
//   promote/network      a network or LLM SDK import, or a fetch() call, in a non-fixture code file
//   promote/fixture      no bad.* or no good.* fixture in the candidate
//   promote/proof        no runner was given, or the runner passed the bad fixture or failed the good one
// Fixtures are exempt from the header and network checks (a scar's bad fixture is the bug), never from the private scan.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { findSecrets } from '../../contract/contract.api.ts';

export interface PromoteFinding { readonly rule: string; readonly path: string; readonly message: string }
export interface FixtureRun { readonly ok: boolean }
export interface PromoteOptions {
  /** Private terms (client, brand, domain names) that must never reach the kit; matched whole-word, case-insensitive. */
  readonly denylist?: readonly string[]
  /** Runs the candidate on one fixture: `ok: false` means the candidate flagged it. */
  readonly runner?: (fixturePath: string) => FixtureRun
}
export interface PromoteReport {
  readonly ok: boolean; readonly findings: readonly PromoteFinding[]; readonly files: readonly string[]
  readonly bad: readonly string[]; readonly good: readonly string[]
}

const CODE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|ya?ml)$/;
const TEXT = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|ya?ml|json|md|txt|sql|html|css)$|^(?:LICENSE|COPYING)(?:\.\w+)?$/;
const MIT_HEADER = /SPDX-License-Identifier:\s*MIT\b|\bMIT License\b/;
const HOME_PATH = /(?:\/(?:Users|home)\/|[A-Za-z]:\\Users\\)[\w.-]+/;
const EMAIL = /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/i;
const NET_MODULES = /^(?:node:)?(?:http|https|http2|net|tls|dgram|dns)$|^(?:undici|axios|got|node-fetch|ky|ws|openai|ollama|cohere-ai|langchain|ai)$/;
const NET_SCOPES = /^@(?:anthropic-ai|google\/generative-ai|google-ai|langchain|ai-sdk|mistralai|huggingface)(?:\/|$)/;
const IMPORT_FROM = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
const FETCH_CALL = /(?:^|[^\w$.])fetch\s*\(/;
const isFixture = (name: string): boolean => /^(?:bad|good)\./.test(name);
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function listFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir).toSorted()) {
      if (name === 'node_modules' || name === '.git') continue;
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) visit(abs);
      else out.push(relative(root, abs).split('\\').join('/'));
    }
  };
  visit(root);
  return out;
}

/** The network / LLM modules a source text imports (and whether it calls fetch). */
export function networkUses(src: string): string[] {
  const hits = [...src.matchAll(IMPORT_FROM)].map((m) => m[1] ?? '').filter((s) => NET_MODULES.test(s) || NET_SCOPES.test(s));
  return FETCH_CALL.test(src) ? [...hits, 'fetch()'] : hits;
}

/** Private-data hits in one text: home paths, emails, secret shapes, denylisted terms. */
export function privateHits(text: string, denylist: readonly string[] = []): string[] {
  const hits: string[] = [];
  if (HOME_PATH.test(text)) hits.push('home path');
  if (EMAIL.test(text)) hits.push('email address');
  for (const s of findSecrets(text)) hits.push(`secret (${s.id})`);
  for (const term of denylist.filter((t) => t.trim() !== '')) {
    if (new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRe(term)}(?:$|[^\\p{L}\\p{N}])`, 'iu').test(text)) hits.push('denylisted private term');
  }
  return [...new Set(hits)];
}

/** Admission checks for a promotion candidate directory. Deterministic: same tree, same options, same report. */
export function checkPromotionCandidate(candidateDir: string, options: PromoteOptions = {}): PromoteReport {
  const files = listFiles(candidateDir);
  const findings: PromoteFinding[] = [];
  const bad = files.filter((f) => basename(f).startsWith('bad.'));
  const good = files.filter((f) => basename(f).startsWith('good.'));
  for (const rel of files) {
    const name = basename(rel);
    if (!TEXT.test(name)) continue;
    const text = readFileSync(join(candidateDir, rel), 'utf8');
    for (const hit of privateHits(text, options.denylist)) findings.push({ rule: 'promote/private', path: rel, message: hit });
    if (/^(?:LICENSE|COPYING)/.test(name) && !/\bMIT\b/.test(text)) {
      findings.push({ rule: 'promote/license', path: rel, message: 'the license is not MIT' });
    }
    if (!CODE.test(name) || isFixture(name)) continue;
    if (!MIT_HEADER.test(text.split('\n').slice(0, 5).join('\n'))) {
      findings.push({ rule: 'promote/license', path: rel, message: 'no MIT header (SPDX-License-Identifier: MIT) in the first 5 lines' });
    }
    for (const use of networkUses(text)) findings.push({ rule: 'promote/network', path: rel, message: `uses ${use}` });
  }
  if (bad.length === 0) findings.push({ rule: 'promote/fixture', path: '.', message: 'no bad.* fixture: nothing proves the guard catches the bug' });
  if (good.length === 0) findings.push({ rule: 'promote/fixture', path: '.', message: 'no good.* fixture: nothing proves the guard passes clean code' });
  if (options.runner === undefined) {
    findings.push({ rule: 'promote/proof', path: '.', message: 'no runner: the bad-fails / good-passes proof was not run' });
  } else {
    for (const f of bad) {
      if (options.runner(join(candidateDir, f)).ok) findings.push({ rule: 'promote/proof', path: f, message: 'the bad fixture PASSES' });
    }
    for (const f of good) {
      if (!options.runner(join(candidateDir, f)).ok) findings.push({ rule: 'promote/proof', path: f, message: 'the good fixture FAILS' });
    }
  }
  return { ok: findings.length === 0, findings, files, bad, good };
}
