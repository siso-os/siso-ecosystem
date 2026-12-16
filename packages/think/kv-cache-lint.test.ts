import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatKvCacheReport, lintKvPrefixContent, lintKvPrefixRepo } from './index.ts';
import { timeBudget } from '../../test-support/time-budget.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const STATIC_RULES = Array.from({ length: 14 }, (_, i) => `- Static invariant #${i + 1}: keep all rules deterministic and cache-aligned.`).join('\n');

test('lintKvPrefixContent: catches dynamic timestamps, Date.now(), elapsedMs, UUIDs, and counters in first 60%', () => {
  const poisoned = [
    '# Agent System Prompt',
    'generatedAt: 2026-12-10T15:30:00Z',
    'now: Date.now()',
    'elapsedMs: 412',
    'commitSha: abcdef123456',
    'requestId: 11111111-2222-4333-8444-555555555555',
    'reviewBy: "2027-03-09"',
    '',
    STATIC_RULES,
  ].join('\n');

  const findings = lintKvPrefixContent('prompts/poisoned.md', poisoned);
  const kinds = new Set(findings.map((f) => f.kind));
  assert.ok(kinds.has('dynamic-timestamp'), 'catches ISO timestamp');
  assert.ok(kinds.has('dynamic-clock-call'), 'catches Date.now()');
  assert.ok(kinds.has('dynamic-telemetry'), 'catches elapsedMs/commitSha');
  assert.ok(kinds.has('dynamic-uuid-entropy'), 'catches literal UUID');
  assert.ok(kinds.has('mutable-version-counter'), 'catches frontmatter reviewBy');

  const first = findings[0];
  assert.ok(first !== undefined);
  assert.equal(first.location, 'prompts/poisoned.md:2');
  assert.ok(first.prefixBytesInvalidated > Buffer.byteLength(STATIC_RULES, 'utf8'));
  assert.match(first.fix, /append-only suffix block/i);
});

test('lintKvPrefixContent: passes cleanly when dynamic telemetry lives in an append-only suffix past 60%', () => {
  const clean = [
    '# Agent System Prompt (KV-Cache Aligned)',
    STATIC_RULES,
    STATIC_RULES,
    '',
    '<!-- APPEND-ONLY VOLATILE SUFFIX -->',
    'generatedAt: 2026-12-10T15:30:00Z',
    'elapsedMs: 412',
    'commitSha: abcdef123456',
    'requestId: 11111111-2222-4333-8444-555555555555',
  ].join('\n');

  const findings = lintKvPrefixContent('prompts/clean.md', clean);
  assert.deepEqual(findings, []);
});

test('lintKvPrefixContent: ignores negated prose advice like "never add Date.now()"', () => {
  const prose = [
    '# Rules',
    '- Inject the clock; never add `Date.now()` or a sleep to make timing pass.',
    STATIC_RULES,
  ].join('\n');
  assert.deepEqual(lintKvPrefixContent('skills/demo/SKILL.md', prose), []);
});

test('lintKvPrefixRepo: live scan of siso-ecosystem runs in <500ms and reports real KV-cache killers', (t) => {
  const report = lintKvPrefixRepo(REPO_ROOT);
  assert.equal(report.schema, 'siso.kv-cache-lint/1');
  assert.ok(report.elapsedMs < timeBudget(500), `expected <500ms, got ${report.elapsedMs}ms`);
  assert.ok(report.filesScanned >= 18, `expected >=18 targets, got ${report.filesScanned}`);

  // Real killers in live repo: BEDROCK-STATUS.json puts mutable version/grade100/benchP50Ms first;
  // skills/*/SKILL.md put mutable reviewBy in top frontmatter; packages/agent-kit/sync.ts puts kitVersion at manifest top.
  const filesHit = new Set(report.findings.map((f) => f.file));
  assert.ok(filesHit.has('BEDROCK-STATUS.json'), 'catches BEDROCK-STATUS.json dynamic prefix fields');
  assert.ok([...filesHit].some((f) => f.startsWith('skills/') && f.endsWith('/SKILL.md')), 'catches SKILL.md prefix metadata');
  assert.ok(filesHit.has('packages/agent-kit/sync.ts'), 'catches packages/agent-kit/sync.ts manifest kitVersion prefix');

  const rendered = formatKvCacheReport(report);
  assert.match(rendered, /^KV-CACHE FAIL /);
  t.diagnostic(
    `live scan: ${report.filesScanned} files (${report.totalBytesScanned}B) in ${report.elapsedMs}ms, `
      + `${report.findings.length} killer(s) invalidating ${report.totalPrefixBytesInvalidated}B`,
  );
});
