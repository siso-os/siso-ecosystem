// Finds the oxlint binary without installing anything: $OXLINT_BIN, then the repo's pinned node_modules/.bin/oxlint,
// then PATH. Fails closed: no runnable binary throws, so a test or refresh never passes on a skipped live check.
// (The npx cache is never searched: it holds whatever version ran last, not the pinned one.)
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO_BIN = fileURLToPath(new URL('../../../node_modules/.bin/oxlint', import.meta.url));

function runs(bin: string): boolean {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
  return r.status === 0 && /\d+\.\d+\.\d+/.test(r.stdout);
}

export function findOxlint(
  env: Readonly<Record<string, string | undefined>> = process.env, repoBin = REPO_BIN, onPath: readonly string[] = ['oxlint'],
): string {
  const candidates = [env['OXLINT_BIN'] ?? '', existsSync(repoBin) ? repoBin : '', ...onPath].filter((c) => c !== '');
  const bin = candidates.find(runs);
  if (bin === undefined) throw new Error(`oxlint not found (tried ${candidates.join(', ')}): run npm ci or set OXLINT_BIN`);
  return bin;
}

/** Parses `oxlint --rules` output (markdown table or column list) into sorted `plugin/rule` ids. */
function parseRuleList(text: string): string[] {
  const out = new Set<string>();
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim();
    const tbl = /^\|\s*([a-z0-9][a-z0-9-]*)\s*\|\s*([a-z0-9_]+(?:-[a-z0-9_]+)*)\s*\|/.exec(trimmed);
    if (tbl !== null && tbl[1] !== undefined && tbl[2] !== undefined) {
      out.add(`${tbl[2]}/${tbl[1]}`);
      continue;
    }
    const m = /^(?:\S*\s+)?([a-z0-9_]+(?:-[a-z0-9_]+)*) ([a-z0-9-]+)$/.exec(trimmed);
    if (m !== null && m[1] !== undefined && m[2] !== undefined) out.add(`${m[1]}/${m[2]}`);
  }
  return [...out].toSorted();
}

export function oxlintVersion(bin: string): string {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
  const m = /(\d+\.\d+\.\d+)/.exec(r.stdout);
  return m?.[1] ?? 'unknown';
}

/** Every rule `oxlint --rules` lists. The format is named: under GITHUB_ACTIONS oxlint picks its github reporter, which
 * lists no rules and exits 0 (1.97.0 on x86_64; CI's first test:cold red). Fails closed: an empty or unreadable list
 * throws with what oxlint said, so a refresh never writes an empty known-rules.json. */
export function liveRuleList(bin: string): string[] {
  const r = spawnSync(bin, ['--rules', '-f', 'default'], { encoding: 'utf8', maxBuffer: 16 << 20 });
  const rules = parseRuleList(r.stdout ?? '');
  if (rules.length > 0) return rules;
  const said = (s: string | null | undefined): string => (s ?? '').trim().replace(/\s+/g, ' ').slice(0, 300) || '(empty)';
  const why = `exit ${String(r.status)}, signal ${String(r.signal)}${r.error === undefined ? '' : `, ${r.error.message}`}`;
  throw new Error(`oxlint --rules listed no rules (${why}): stdout ${said(r.stdout)}; stderr ${said(r.stderr)}`);
}
