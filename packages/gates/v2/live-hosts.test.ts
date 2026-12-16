import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { runV2 } from './engine.ts';

// corpus/RETIRED-CLAIMS.json is the kit's register of retired wordings: it quotes what is banned, by design, and every kit
// consumer tamper-guards it (ENFORCEMENT_PLANE). Like gates.config.json (which holds liveHosts) it is skipped by construction.
// Only that exact path is skipped: a host in any other record, a same-named file elsewhere, or code stays an error.
const HOST = 'live.example.com';
const FILES: Record<string, string> = {
  'package.json': '{"name":"live-probe","type":"module"}\n',
  'gates.config.json': `{"liveHosts":["${HOST}"],"exemptions":{"max":0},"exclude":[]}\n`,
  'corpus/RETIRED-CLAIMS.json': `{"claims":[{"id":"bakery-host","wording":"orders post to ${HOST}","reason":"moved to DEV"}]}\n`,
  'corpus/OPEN-CLAIMS.json': `{"claims":[{"id":"dental-host","wording":"bookings post to ${HOST}"}]}\n`,
  'docs/RETIRED-CLAIMS.json': `{"claims":[{"id":"copy","wording":"${HOST}"}]}\n`,
  'src/client.ts': `export const base = 'https://${HOST}/api';\n`,
};

test('live/host-literal skips only the kit register of retired wordings; records, look-alikes and code stay errors', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'v2-live-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  for (const [f, text] of Object.entries(FILES)) { mkdirSync(join(repo, dirname(f)), { recursive: true }); writeFileSync(join(repo, f), text); }
  const commit = ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'];
  for (const args of [['init', '-q'], ['add', '-A'], commit]) execFileSync('git', args, { cwd: repo });
  const r = await runV2({ repo, today: '2026-12-13', env: { ...process.env, SISO_GATES_NO_CACHE: '1', SISO_LIVE_HOSTS: '' } });
  const hits = r.findings.filter((f) => f.rule === 'live/host-literal').map((f) => `${f.file}:${f.severity}`).toSorted();
  assert.deepEqual(hits, ['corpus/OPEN-CLAIMS.json:error', 'docs/RETIRED-CLAIMS.json:error', 'src/client.ts:error']);
});
