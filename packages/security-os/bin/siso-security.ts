#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// siso security: the scorecard of a repo, or the CycloneDX list of what it installs. Exit: 0 nothing found, 1 found, 2 cannot tell.
import { readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { ASVS_L2_MATRIX, CWE_WEAKNESS_MATRIX, evaluateAsvsBaseline } from '../asvs-baseline-gate.ts';
import type { DataClassification } from '../free-endpoint-data-wall.ts';
import { assertEndpointDataWall } from '../free-endpoint-data-wall.ts';
import type { Scorecard } from '../index.ts';
import { LOCKFILE, openRepo, readLock, runSecurityAudit, toCycloneDx } from '../index.ts';
import {
  canonicalJson,
  createSlsaProvenance,
  IN_TOTO_STATEMENT_V1,
  SLSA_PROVENANCE_V1,
  verifySlsaProvenance,
} from '../provenance-attest.ts';
import { assertSafeEgressUrl } from '../ssrf-egress-gate.ts';

const USAGE =
  'usage: siso security [folder] [--advisories <osv.json|folder|kev.json>]... [--fail-at low|moderate|high|critical]' +
  ' [--exclude <glob>]... [--json]\n' +
  '       siso security sbom [folder]\n' +
  '       siso security asvs [folder]\n' +
  '       siso security check-url <url> [--allow-host <host>]...\n' +
  '       siso security check-endpoint <url> [--model <id>] [--classification <level>] [--zero-retention]\n' +
  '       siso security attest <file> --repo <url> --commit <sha> --builder <id> [--invocation <id>]\n' +
  '       siso security verify-attest <attestation.json> <file> [--commit <sha>]\n';
const MARK = { passed: 'PASS', failed: 'FAIL', 'nothing-to-check': ' -- ', 'not-run': ' ?? ' } as const;

export function render(card: Scorecard): string {
  const out = card.domains.flatMap((d) => [
    `${MARK[d.status]} ${d.id}: ${d.what}`,
    ...d.controls.map(
      (c) => `       ${MARK[c.status]} ${c.id}${c.findings ? ` (${c.findings})` : ''}${c.status === 'not-run' ? `: ${c.why ?? ''}, ${c.by}` : ''}`,
    ),
  ]);
  for (const f of card.findings) out.push('', `${f.file}:${f.line} ${f.rule}`, `  ${f.message}`, `  ${f.fix}`);
  const count = (status: string): number => card.domains.flatMap((d) => d.controls).filter((c) => c.status === status).length;
  out.push(
    '',
    `${card.ok ? 'PASS' : 'FAIL'} ${card.findings.length} finding(s) in ${card.files} files, ${card.ms} ms, 0 tokens. ` +
      `Controls: ${count('passed')} passed, ${count('failed')} failed, ${count('nothing-to-check')} had nothing` +
      ` to check, ${count('not-run')} not run here (??).`,
  );
  return `${out.join('\n')}\n`;
}

function sbom(root: string): string {
  const lock = openRepo(root).files.find((f) => LOCKFILE.test(f) && !f.includes('/'));
  if (lock === undefined) throw new Error(`no lockfile in ${root}`);
  let own: unknown = null;
  try {
    own = parseJson(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    own = null;
  }
  const said = (key: string, or: string): string => (isRecord(own) && typeof own[key] === 'string' ? own[key] : or);
  const bom = toCycloneDx(readLock(lock, readFileSync(join(root, lock), 'utf8')), {
    name: said('name', basename(root)),
    version: said('version', '0.0.0'),
  });
  return `${JSON.stringify(bom, null, 2)}\n`;
}

export function main(
  argv: readonly string[],
  print: (s: string) => void = (s) => {
    process.stdout.write(s);
  },
): number {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        advisories: { type: 'string', multiple: true },
        'fail-at': { type: 'string' },
        exclude: { type: 'string', multiple: true },
        'allow-host': { type: 'string', multiple: true },
        model: { type: 'string' },
        classification: { type: 'string' },
        'zero-retention': { type: 'boolean' },
        repo: { type: 'string' },
        commit: { type: 'string' },
        builder: { type: 'string' },
        invocation: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean' },
      },
    });
    if (values.help) {
      print(USAGE);
      return 0;
    }
    const sub = positionals[0];
    if (sub === 'asvs') {
      const root = resolve(positionals[1] ?? '.');
      const evalRes = evaluateAsvsBaseline(new Set(openRepo(root).files), ASVS_L2_MATRIX, CWE_WEAKNESS_MATRIX);
      print(`${JSON.stringify(evalRes, null, 2)}\n`);
      return evalRes.findings.length === 0 ? 0 : 1;
    }
    if (sub === 'check-url') {
      const target = positionals[1];
      if (!target) throw new Error('check-url requires a URL');
      const url = assertSafeEgressUrl(target, values['allow-host'] ? { allowHosts: values['allow-host'] } : {});
      print(`${JSON.stringify({ ok: true, url: url.href })}\n`);
      return 0;
    }
    if (sub === 'check-endpoint') {
      const endpoint = positionals[1];
      if (!endpoint) throw new Error('check-endpoint requires a URL');
      const cls = (['public', 'internal', 'client', 'pii', 'regulated'] as const).find(
        (c): c is DataClassification => c === (values.classification ?? 'client'),
      );
      if (!cls) throw new Error(`unknown classification ${String(values.classification)}`);
      assertEndpointDataWall({
        endpoint,
        ...(values.model !== undefined ? { model: values.model } : {}),
        classification: cls,
        zeroRetention: values['zero-retention'] === true,
      });
      print(`${JSON.stringify({ ok: true, endpoint, classification: cls })}\n`);
      return 0;
    }
    if (sub === 'attest') {
      const artifact = positionals[1];
      if (!artifact || !values.repo || !values.commit || !values.builder) {
        throw new Error('attest requires <file> --repo <url> --commit <sha> --builder <id>');
      }
      const bytes = readFileSync(resolve(artifact));
      const now = new Date().toISOString();
      const env = createSlsaProvenance({
        sourceRepo: values.repo,
        commitSha: values.commit,
        builderId: values.builder,
        invocationId: values.invocation ?? `cli-${values.commit.slice(0, 12)}`,
        startedOn: now,
        finishedOn: now,
        subjects: [{ name: basename(artifact), bytes }],
      });
      print(
        `${canonicalJson({ schema: `${IN_TOTO_STATEMENT_V1}#${SLSA_PROVENANCE_V1}`, ...env })}\n`,
      );
      return 0;
    }
    if (sub === 'verify-attest') {
      const attestPath = positionals[1],
        artifact = positionals[2];
      if (!attestPath || !artifact) throw new Error('verify-attest requires <attestation.json> <file>');
      const env = parseJson(readFileSync(resolve(attestPath), 'utf8'));
      const res = verifySlsaProvenance(env, {
        artifacts: [{ name: basename(artifact), bytes: readFileSync(resolve(artifact)) }],
        ...(values.commit !== undefined ? { expectedCommitSha: values.commit } : {}),
      });
      print(`${JSON.stringify(res, null, 2)}\n`);
      return res.ok ? 0 : 1;
    }
    const listing = sub === 'sbom',
      root = resolve(positionals[listing ? 1 : 0] ?? '.');
    if (positionals.length > (listing ? 2 : 1)) throw new Error('name one folder');
    if (listing) {
      print(sbom(root));
      return 0;
    }
    const failAt = (['low', 'moderate', 'high', 'critical'] as const).find((one) => one === values['fail-at']);
    if (values['fail-at'] !== undefined && !failAt) throw new Error(`--fail-at does not know ${values['fail-at']}`);
    const card = runSecurityAudit(root, {
      ...(values.advisories ? { advisories: values.advisories } : {}),
      ...(failAt ? { failAt } : {}),
      ...(values.exclude ? { exclude: values.exclude } : {}),
    });
    print(values.json ? `${JSON.stringify(card, null, 2)}\n` : render(card));
    return card.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`siso security: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
