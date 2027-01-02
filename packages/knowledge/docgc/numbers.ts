// ungraded-number: the repo's own bin/siso-unsourced-numbers.ts, run over the inbox docs (plans and research). When
// the resolved tool path is this checkout's own bin/siso-unsourced-numbers.ts, it runs in-process to avoid Node + TS
// startup overhead; custom/external tools keep the subprocess path. Findings come back as `file:line: message`; anything
// else from a failing run is a tool error (exit 2).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { isRecord, readJsonFile } from '../../contract/contract.api.ts';
import { lintText as lintProse, type Retired } from '../../scan/scan.api.ts';
import type { Finding } from './checks.ts';

export type Numbers = { readonly findings: readonly Finding[] } | { readonly error: string };

const FIX = 'append a grade on the line ([MEASURED: <receipt>], [PRIMARY: <locator>], '
  + '[DERIVED: <formula>], [VENDOR_CLAIM] or [UNVERIFIED]) or delete the number';
const SELF_NUMBERS_BIN = resolve(import.meta.dirname, '../../../bin/siso-unsourced-numbers.ts');
const REFERENCE_DEFINITION = /^( {0,3}\[[^\]\n]+\]:)([ \t]*<?\S+>?(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*)$/gm;
const blank = (s: string): string => s.replace(/[^\n]/g, ' ');

/** Mirrors bin/siso-unsourced-numbers.ts so the in-process path produces byte-identical findings. */
function maskLinkDestinations(text: string): string {
  let out = '';
  let i = 0;
  for (let at = text.indexOf('](', i); at >= 0; at = text.indexOf('](', i)) {
    let depth = 1;
    let j = at + 2;
    for (; j < text.length && depth > 0 && text.charAt(j) !== '\n'; j++) depth += text.charAt(j) === '(' ? 1 : text.charAt(j) === ')' ? -1 : 0;
    if (depth > 0) { out += text.slice(i, at + 2); i = at + 2; continue; }
    out += text.slice(i, at + 2) + blank(text.slice(at + 2, j - 1));
    i = j - 1;
  }
  out += text.slice(i);
  return out
    .replace(REFERENCE_DEFINITION, (_m, head: string, rest: string) => head + blank(rest))
    .replace(/<https?:\/\/[^>\s]*>/g, blank)
    .replace(/\bhttps?:\/\/[^\s)\]>]+/g, blank);
}

function isSelfNumbersBin(bin: string): boolean {
  if (!existsSync(SELF_NUMBERS_BIN)) return false;
  try {
    return realpathSync(bin) === realpathSync(SELF_NUMBERS_BIN);
  } catch {
    return false;
  }
}

function parseRetired(raw: unknown, retiredFile: string): Retired[] {
  if (!isRecord(raw) || !Array.isArray(raw['claims'])) throw new Error(`${retiredFile} lacks a claims array`);
  const out: Retired[] = [];
  for (const c of raw['claims']) {
    if (!isRecord(c) || typeof c['id'] !== 'string' || typeof c['pattern'] !== 'string' || typeof c['reason'] !== 'string') {
      throw new Error(`${retiredFile} has a malformed claim`);
    }
    out.push({ id: c['id'], pattern: c['pattern'], reason: c['reason'] });
  }
  return out;
}

function runInProcess(root: string, files: readonly string[], retired: string): Numbers {
  try {
    const claims = existsSync(retired) ? parseRetired(readJsonFile(retired), retired) : [];
    const findings: Finding[] = [];
    for (const f of files) {
      const abs = resolve(root, f);
      if (!existsSync(abs)) throw new Error(`${f} does not exist`);
      const rel = relative(root, abs);
      if (!files.includes(rel)) continue;
      for (const hit of lintProse(maskLinkDestinations(readFileSync(abs, 'utf8')), rel, claims)) {
        findings.push({ code: 'ungraded-number', file: rel, line: hit.line, message: hit.message, fix: FIX });
      }
    }
    return { findings };
  } catch (e) {
    return { error: `numbers tool exited 2: siso-unsourced-numbers: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export function ungradedNumbers(root: string, files: readonly string[], tool: string | null): Numbers {
  if (!files.length) return { findings: [] };
  const bin = tool ?? join(root, 'bin', 'siso-unsourced-numbers.ts');
  if (!existsSync(bin)) return { error: `inbox docs exist but the numbers tool ${bin} does not (pass --numbers-tool)` };
  const retired = join(root, 'corpus', 'RETIRED-CLAIMS.json');
  if (isSelfNumbersBin(bin)) return runInProcess(root, files, retired);
  const r = spawnSync(process.execPath, [bin, '--check', ...(existsSync(retired) ? ['--retired', retired] : []), ...files], { cwd: root, encoding: 'utf8' });
  if (r.status === 0) return { findings: [] };
  const findings = (r.stderr ?? '').split('\n')
    .map((l) => /^(.+?):(\d+): (.+)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null && files.includes(m[1] ?? ''))
    .map((m) => ({ code: 'ungraded-number' as const, file: m[1] ?? '', line: Number(m[2]), message: m[3] ?? '', fix: FIX }));
  return r.status === 1 && findings.length
    ? { findings }
    : { error: `numbers tool exited ${String(r.status)}: ${(r.stderr || r.stdout || '').trim().slice(0, 300)}` };
}
