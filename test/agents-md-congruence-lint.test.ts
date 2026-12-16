// Planted-defect negative-control & congruence tests for CANTRIP-03 (bin/siso-agents-md-congruence-lint.ts).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_MAX_ROOT_BYTES,
  DEFAULT_MAX_SHIM_BYTES,
  DEFAULT_MAX_SKILL_LINES,
  RAIL_LAW_PATH,
  lintRepo,
  loadRailLaw,
  type CongruenceReport,
} from '../packages/agent-kit/congruence-lint.api.ts';

const REPO_ROOT = join(import.meta.dirname, '..');
const CLI = join(REPO_ROOT, 'bin', 'siso-agents-md-congruence-lint.ts');

const CLEAN_AGENTS = [
  '# Demo Repo AGENTS.md',
  '',
  '## Commands',
  '- `npm run typecheck`',
  '- `npm run lint` (enforces `--max-warnings 0`)',
  '- `npm run test`',
  '- `npm run gates` requires Trust Tier T3',
  '- `npm run verify`, `npm run prove`, `ast-grep`, `quint`',
  '- `custom-gate` and `docs/guide.md` via [guide](./docs/guide.md)',
  '- Every CI job runs with `TZ=UTC`.',
  '',
].join('\n');

const CLEAN_CLAUDE = '@AGENTS.md\n';

const CLEAN_SKILL = [
  '---',
  'name: demo-skill',
  'description:',
  '  Deterministic skill with multiline YAML description.',
  '# yaml comment',
  '---',
  '',
  '# Demo Skill',
  '',
  'See [local guide](<./references/guide.md#top>) and [external](https://example.com/docs).',
  '```md',
  '[ignored-in-fence](../outside.md)',
  '```',
  '',
].join('\n');

const CLEAN_SPELL = [
  '---',
  'name: "demo-spell"',
  "description: 'Concise spell under the line cap.'",
  '---',
  '',
  'Run `npm run test`.',
  '',
].join('\n');

const CLEAN_WORKFLOW = [
  '# workflow comment',
  'name: ci',
  'on: [pull_request]',
  'jobs:',
  '  verify:',
  '    runs-on: ubuntu-24.04',
  '    steps:',
  '      - run: npm ci',
  "      - run: 'npm run typecheck'",
  '      - run: npm run lint -- --max-warnings 0',
  '      - run: npm run sg',
  '      - run: npm run verify:ci',
  '      - run: npm run prove:verify-live',
  '      - run: npm run formal:typecheck',
  '      - run: |',
  '          # npm run locks (comment must be ignored)',
  '',
  '          curl -fsSL https://example.com --limit 10',
  '          echo --threshold 99',
  '          npm run test',
  '          npm run gates -- --fail-below T3',
  '          node bin/siso-custom-gate.ts',
  '        env:',
  '          TZ: UTC',
  '',
].join('\n');

function makeFixture(t: test.TestContext, files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'siso-congruence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function baseFiles(): Record<string, string> {
  return {
    'AGENTS.md': CLEAN_AGENTS,
    'CLAUDE.md': CLEAN_CLAUDE,
    'docs/guide.md': '# Guide\n',
    'skills/demo-skill/SKILL.md': CLEAN_SKILL,
    'skills/demo-skill/references/guide.md': '# Local Guide\n',
    'spells/demo-spell/SPELL.md': CLEAN_SPELL,
    '.github/workflows/ci.yml': CLEAN_WORKFLOW,
  };
}

function runCli(args: readonly string[]): { readonly status: number | null; readonly report: CongruenceReport; readonly stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['NODE_TEST_CONTEXT'];
  const res = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env });
  const parsed: unknown = JSON.parse(res.stdout);
  assert.equal(typeof parsed, 'object');
  assert.ok(parsed !== null);
  return { status: res.status, report: parsed as CongruenceReport, stderr: res.stderr };
}

test('CLI subprocess: clean fixture exits 0, defect exits 1, unreadable/bad-flag exits 2', (t) => {
  const cleanDir = makeFixture(t, baseFiles());
  const okRes = runCli(['--repo', cleanDir]);
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.equal(okRes.report.ok, true);
  assert.equal(okRes.report.exitCode, 0);
  assert.equal(okRes.report.agentsBytes, Buffer.byteLength(CLEAN_AGENTS, 'utf8'));
  assert.equal(okRes.report.claudeShimValid, true);
  assert.deepEqual(okRes.report.skillViolations, []);
  assert.deepEqual(okRes.report.pathEscapes, []);
  assert.deepEqual(okRes.report.undocumentedCiGates, []);
  assert.equal(okRes.report.tokens, 0);
  assert.equal(okRes.report.costUsd, 0);

  const badFiles = baseFiles();
  badFiles['AGENTS.md'] = `${CLEAN_AGENTS}${'a'.repeat(33_000 - Buffer.byteLength(CLEAN_AGENTS, 'utf8'))}`;
  const failRes = runCli(['--repo', makeFixture(t, badFiles)]);
  assert.equal(failRes.status, 1);
  assert.equal(failRes.report.ok, false);
  assert.equal(failRes.report.exitCode, 1);
  assert.equal(failRes.report.agentsBytes, 33_000);
  assert.match(failRes.stderr, /exceeding maxRootBytes/);

  const missingRes = runCli(['--repo', '/nonexistent/siso-congruence-missing']);
  assert.equal(missingRes.status, 2);
  assert.equal(missingRes.report.ok, false);
  assert.equal(missingRes.report.exitCode, 2);
  assert.equal(missingRes.report.agentsBytes, 0);
  assert.match(missingRes.stderr, /repo unreadable/);

  const badFlagRes = runCli(['--repo', cleanDir, '--max-root-bytes', '0']);
  assert.equal(badFlagRes.status, 2);
  assert.equal(badFlagRes.report.exitCode, 2);
  assert.match(badFlagRes.stderr, /positive integer/);
});

test('planted defect 1: AGENTS.md over cap, missing, empty, or non-directory repo path', (t) => {
  const padded = baseFiles();
  padded['AGENTS.md'] = 'x'.repeat(DEFAULT_MAX_ROOT_BYTES + 1);
  const rPad = lintRepo({ repo: makeFixture(t, padded) });
  assert.equal(rPad.report.ok, false);
  assert.equal(rPad.report.exitCode, 1);
  assert.equal(rPad.report.agentsBytes, DEFAULT_MAX_ROOT_BYTES + 1);
  assert.match(rPad.diagnostics[0] ?? '', /exceeding maxRootBytes/);

  const missing = baseFiles();
  delete missing['AGENTS.md'];
  const rMiss = lintRepo({ repo: makeFixture(t, missing) });
  assert.equal(rMiss.report.exitCode, 1);
  assert.equal(rMiss.report.agentsBytes, 0);
  assert.match(rMiss.diagnostics[0] ?? '', /AGENTS\.md is missing/);

  const empty = baseFiles();
  empty['AGENTS.md'] = '';
  const rEmpty = lintRepo({ repo: makeFixture(t, empty) });
  assert.equal(rEmpty.report.exitCode, 1);
  assert.match(rEmpty.diagnostics[0] ?? '', /AGENTS\.md is empty/);

  const fileRepo = makeFixture(t, { 'file.txt': 'not a dir' });
  const rNotDir = lintRepo({ repo: join(fileRepo, 'file.txt') });
  assert.equal(rNotDir.report.exitCode, 2);
  assert.match(rNotDir.diagnostics[0] ?? '', /not a directory/);
});

test('planted defect 2: CLAUDE.md >500 B, duplicated prose, missing @AGENTS.md, headings, >6 lines', (t) => {
  const overCap = baseFiles();
  overCap['CLAUDE.md'] = `@AGENTS.md\n${'word '.repeat(130)}\n`;
  assert.ok(Buffer.byteLength(overCap['CLAUDE.md'], 'utf8') > DEFAULT_MAX_SHIM_BYTES);
  const rOver = lintRepo({ repo: makeFixture(t, overCap) });
  assert.equal(rOver.report.claudeShimValid, false);
  assert.equal(rOver.report.exitCode, 1);
  assert.match(rOver.diagnostics[0] ?? '', /exceeding maxShimBytes/);

  const exactCap = baseFiles();
  const exactPrefix = '@AGENTS.md\n\nline2\nline3\nline4\nline5\n';
  exactCap['CLAUDE.md'] = `${exactPrefix}${'z'.repeat(DEFAULT_MAX_SHIM_BYTES - Buffer.byteLength(exactPrefix, 'utf8'))}`;
  assert.equal(Buffer.byteLength(exactCap['CLAUDE.md'], 'utf8'), DEFAULT_MAX_SHIM_BYTES);
  const rExact = lintRepo({ repo: makeFixture(t, exactCap) });
  assert.equal(rExact.report.claudeShimValid, true);
  assert.equal(rExact.report.ok, true);

  const rule24 = 'Run verify before push!!';
  assert.equal(rule24.length, 24);
  const dup = baseFiles();
  dup['AGENTS.md'] = `${CLEAN_AGENTS}\n${rule24}\n`;
  dup['CLAUDE.md'] = `@AGENTS.md\nRun  verify  before  push!!\n`;
  const rDup = lintRepo({ repo: makeFixture(t, dup) });
  assert.equal(rDup.report.claudeShimValid, false);
  assert.match(rDup.diagnostics[0] ?? '', /duplicates AGENTS\.md prose/);

  const noDir = baseFiles();
  noDir['CLAUDE.md'] = 'Read the root manual first.\n';
  assert.equal(lintRepo({ repo: makeFixture(t, noDir) }).report.claudeShimValid, false);

  const headings = baseFiles();
  headings['CLAUDE.md'] = '@AGENTS.md\n# Heading One\n# Heading Two\n';
  assert.equal(lintRepo({ repo: makeFixture(t, headings) }).report.claudeShimValid, false);

  const manyLines = baseFiles();
  manyLines['CLAUDE.md'] = '@AGENTS.md\na\nb\nc\nd\ne\nf\n';
  assert.equal(lintRepo({ repo: makeFixture(t, manyLines) }).report.claudeShimValid, false);

  const noClaude = baseFiles();
  delete noClaude['CLAUDE.md'];
  const rNone = lintRepo({ repo: makeFixture(t, noClaude) });
  assert.equal(rNone.report.claudeShimValid, true);
  assert.equal(rNone.report.ok, true);
});

test('planted defect 3: SKILL/SPELL path escapes, HTML/ref links, exact lines, YAML & line budget', (t) => {
  const esc = baseFiles();
  esc['AGENTS.md'] = `${CLEAN_AGENTS}\n[escape-root](../outside-repo.md)\n`;
  esc['skills/demo-skill/SKILL.md'] = [
    '---',
    'name: demo-skill',
    'description: Skill with three escape vectors.',
    '---',
    '[bundle](../outside.md)',
    '[repo](../../../etc/hosts)',
    '<a href="/etc/passwd">abs</a>',
    '[ref]: ~/secret.txt',
  ].join('\n');
  const rEsc = lintRepo({ repo: makeFixture(t, esc) });
  assert.equal(rEsc.report.exitCode, 1);
  assert.deepEqual(
    rEsc.report.pathEscapes.map((e) => `${e.file}:${e.line}:${e.reason}`),
    [
      'AGENTS.md:12:escapes-repo-root',
      'skills/demo-skill/SKILL.md:5:escapes-bundle-root',
      'skills/demo-skill/SKILL.md:6:escapes-repo-root',
      'skills/demo-skill/SKILL.md:7:absolute-path-escape',
      'skills/demo-skill/SKILL.md:8:absolute-path-escape',
    ],
  );

  const badFm = baseFiles();
  badFm['skills/bad-q/SKILL.md'] = '\uFEFF---\nname: "unclosed\ndescription: d\n---\n';
  badFm['skills/bad-sq/SKILL.md'] = "---\nname: 'unclosed\ndescription: d\n---\n";
  badFm['skills/unclosed/SKILL.md'] = '---\nname: u\ndescription: d\n';
  badFm['skills/dup/SKILL.md'] = '---\nname: a\nname: b\ndescription: d\n---\n';
  badFm['skills/tab/SKILL.md'] = '---\nname: a\n\tdescription: d\n---\n';
  badFm['skills/indent0/SKILL.md'] = '---\n  orphan: 1\nname: a\ndescription: d\n---\n';
  badFm['skills/nodesc/SKILL.md'] = '---\nname: only-name\n---\n';
  badFm['skills/noname/SKILL.md'] = '---\ndescription: only-desc\n---\n';
  badFm['skills/malformed/SKILL.md'] = '---\nname: ok\nnot-a-kv-line\ndescription: d\n---\n';
  badFm['spells/no-fm/SPELL.md'] = '# Missing frontmatter\n';
  badFm['skills/over-lines/SKILL.md'] = `${CLEAN_SKILL}${'line\n'.repeat(DEFAULT_MAX_SKILL_LINES)}`;
  const rFm = lintRepo({ repo: makeFixture(t, badFm) });
  assert.equal(rFm.report.exitCode, 1);
  assert.equal(rFm.report.skillViolations.filter((v) => v.rule === 'skill/frontmatter').length, 10);
  assert.equal(rFm.report.skillViolations.filter((v) => v.rule === 'skill/line-budget').length, 1);
});

test('planted defect 4: undocumented hard CI gates, caps, tools, shell caps, and deduplication', (t) => {
  const wf = baseFiles();
  wf['.github/workflows/ci.yml'] = [
    CLEAN_WORKFLOW,
    '      - run: npm run locks',
    '      - run: npm run locks',
    '      - run: npm run cache-lint',
    '      - run: node bin/siso-diff-mutants.ts --threshold 80',
    '      - run: test "$(wc -c < dist.js)" -le 4096 || exit 1',
    '',
  ].join('\n');
  const rWf = lintRepo({ repo: makeFixture(t, wf) });
  assert.equal(rWf.report.exitCode, 1);
  assert.deepEqual(
    rWf.report.undocumentedCiGates.map((g) => `${g.kind}:${g.gate}`),
    [
      'ci-script:npm run locks',
      'ci-script:npm run cache-lint',
      'ci-cap:--threshold 80',
      'ci-tool:siso-diff-mutants.ts',
      'ci-shell-cap:shell-cap -le 4096',
    ],
  );
  assert.ok(rWf.report.undocumentedCiGates.every((g) => g.line >= 20));

  const minimal = makeFixture(t, { 'AGENTS.md': CLEAN_AGENTS, 'skills/empty-skill/README.md': '# empty\n' });
  const rMin = lintRepo({ repo: minimal });
  assert.equal(rMin.report.ok, true);
  assert.deepEqual(rMin.report.undocumentedCiGates, []);
  assert.deepEqual(rMin.report.skillViolations, []);
});

test('rail-split contract loader & real siso-ecosystem self-lint', (t) => {
  const rail = loadRailLaw(REPO_ROOT);
  assert.ok(rail !== null, `${RAIL_LAW_PATH} must exist and parse`);
  assert.equal(rail.schema, 'siso.ablation-rail-split/1');
  assert.equal(rail.cheapRailTier, 'T0-cantrip');
  assert.deepEqual(rail.frontierModels, ['claude-opus-5-5', 'gemini-4-neon']);

  const badRail = makeFixture(t, { [RAIL_LAW_PATH]: '{"schema":""}\n' });
  assert.equal(loadRailLaw(badRail), null);
  assert.equal(loadRailLaw(makeFixture(t, {})), null);

  const { report } = lintRepo({ repo: REPO_ROOT });
  assert.ok(report.agentsBytes > 0 && report.agentsBytes <= DEFAULT_MAX_ROOT_BYTES);
  assert.equal(report.claudeShimValid, true);
  assert.deepEqual(report.pathEscapes, []);
  assert.equal(report.tokens, 0);
  assert.equal(report.costUsd, 0);
});
