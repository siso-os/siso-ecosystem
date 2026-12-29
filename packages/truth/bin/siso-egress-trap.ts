#!/usr/bin/env node
// Standalone CLI for packages/truth/egress-trap.ts: evaluates host/URL egress policy deterministically.
import { existsSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { EGRESS_TRAP_SCHEMA, extractFetchTarget, isHostAllowed, normalizeHost } from '../egress-trap.ts';

export interface EgressCliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

export function runEgressTrapCli(argv: readonly string[], io: EgressCliIo): 0 | 1 | 2 {
  let values: { allow: string[]; 'no-loopback': boolean; check: string[]; json: boolean };
  try {
    const parsed = parseArgs({
      args: [...argv],
      options: {
        allow: { type: 'string', multiple: true, default: [] },
        'no-loopback': { type: 'boolean', default: false },
        check: { type: 'string', multiple: true, default: [] },
        json: { type: 'boolean', default: false },
      },
    });
    values = parsed.values;
  } catch (e) {
    io.err(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (values.check.length === 0) {
    io.err('usage: siso-egress-trap --check <url-or-host> [--allow <host>] [--no-loopback] [--json]');
    return 2;
  }
  const allowHosts = values.allow.flatMap((entry) => entry.split(',')).map((s) => s.trim()).filter(Boolean);
  const policy = { allowLoopback: !values['no-loopback'], allowHosts };
  const results = values.check.map((target) => {
    const host = target.includes('://') ? extractFetchTarget(target).host : normalizeHost(target);
    const allowed = isHostAllowed(host, policy);
    return { target, host, allowed, code: allowed ? 'ALLOWED' : 'UNMAPPED_REFUSED' };
  });
  const ok = results.every((r) => r.allowed);
  if (values.json) {
    io.out(JSON.stringify({ schema: EGRESS_TRAP_SCHEMA, ok, allowLoopback: policy.allowLoopback, allowHosts, results }, null, 2));
  } else {
    for (const r of results) io.out(`${r.code.padEnd(16)} ${r.target} (host=${r.host || '<invalid>'})`);
  }
  return ok ? 0 : 1;
}

if (process.argv[1] !== undefined && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = runEgressTrapCli(process.argv.slice(2), {
    out: (l) => { console.log(l); },
    err: (l) => { console.error(l); },
  });
}
