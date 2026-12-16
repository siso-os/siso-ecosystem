// ungraded-number: the repo's own bin/siso-unsourced-numbers.ts, run over the inbox docs (plans and research). Its
// findings come back on stderr as `file:line: message`; anything else from a failing run is a tool error (exit 2).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Finding } from './checks.ts';

export type Numbers = { readonly findings: readonly Finding[] } | { readonly error: string };

export function ungradedNumbers(root: string, files: readonly string[], tool: string | null): Numbers {
  if (!files.length) return { findings: [] };
  const bin = tool ?? join(root, 'bin', 'siso-unsourced-numbers.ts');
  if (!existsSync(bin)) return { error: `inbox docs exist but the numbers tool ${bin} does not (pass --numbers-tool)` };
  const retired = join(root, 'corpus', 'RETIRED-CLAIMS.json');
  const r = spawnSync(process.execPath, [bin, '--check', ...(existsSync(retired) ? ['--retired', retired] : []), ...files], { cwd: root, encoding: 'utf8' });
  if (r.status === 0) return { findings: [] };
  const findings = (r.stderr ?? '').split('\n').map((l) => /^(.+?):(\d+): (.+)$/.exec(l)).filter((m): m is RegExpExecArray => m !== null && files.includes(m[1] ?? ''))
    .map((m) => ({ code: 'ungraded-number' as const, file: m[1] ?? '', line: Number(m[2]), message: m[3] ?? '', fix: 'append a grade on the line ([MEASURED: <receipt>], [PRIMARY: <locator>], [DERIVED: <formula>], [VENDOR_CLAIM] or [UNVERIFIED]) or delete the number' }));
  return r.status === 1 && findings.length ? { findings } : { error: `numbers tool exited ${String(r.status)}: ${(r.stderr || r.stdout || '').trim().slice(0, 300)}` };
}
