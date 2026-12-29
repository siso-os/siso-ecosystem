// SPDX-License-Identifier: MIT
// Planted-fault & clean tests for Supply-Chain Release Lifecycle Gate (`siso.release-lifecycle/1`, OS #8).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  RELEASE_LIFECYCLE_SCHEMA,
  auditFeatureFlags,
  auditForkUpkeep,
  auditReleaseLifecycle,
  auditRuntimeEol,
  extractFlagReferencesFromSource,
  extractRuntimeObservationsFromFiles,
  parseForkManifest,
  type FeatureFlagsInput,
  type ForkUpkeepInput,
  type ReleaseLifecycleReport,
} from './release-lifecycle.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = resolve(HERE, 'bin/siso-lifecycle-gate.ts');
const KIT_BIN_PATH = resolve(HERE, '../../bin/siso-kit.ts');
const NOW = '2026-12-29';

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'siso-lifecycle-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCliProc(
  scriptPath: string,
  args: readonly string[],
): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, TZ: 'UTC' },
    timeout: 30_000,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function cleanFlagsInput(over: Partial<FeatureFlagsInput> = {}): FeatureFlagsInput {
  return {
    nowIso: NOW,
    flags: [
      {
        name: 'checkout_v2',
        kind: 'release',
        defaultValue: false,
        owner: '@team/payments',
        createdAt: '2026-11-15',
        removeBy: '2027-02-01',
        domains: ['payment'],
        killSwitch: 'ks_checkout_v2',
      },
      {
        name: 'ks_checkout_v2',
        kind: 'kill-switch',
        defaultValue: false,
        owner: '@team/payments',
        createdAt: '2024-01-10',
      },
      {
        name: 'ui_compact_table',
        kind: 'experiment',
        defaultValue: 'off',
        owner: '@team/web',
        createdAt: '2026-12-01',
        removeBy: '2027-01-31',
      },
    ],
    codeReferences: [
      { flag: 'checkout_v2', file: 'src/checkout.ts', line: 12 },
      { flag: 'ks_checkout_v2', file: 'src/checkout.ts', line: 14 },
    ],
    ...over,
  };
}

function cleanForksInput(over: Partial<ForkUpkeepInput> = {}): ForkUpkeepInput {
  return {
    nowIso: NOW,
    forks: [
      {
        name: 'fast-parser',
        upstreamRepo: 'https://github.com/example/fast-parser',
        upstreamSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
        spdx: 'MIT',
        commitsBehind: 4,
        securityPatchesBehind: 0,
        lastSyncedAt: '2026-12-01',
        patchCount: 1,
        rationale: 'Backport deterministic AST node ordering for zero-diff output',
      },
      {
        name: 'dual-licensed-util',
        upstreamSha: 'deadbeef1234',
        spdx: 'MIT OR Apache-2.0',
        commitsBehind: 0,
        securityPatchesBehind: 0,
        daysSinceSync: 10,
        patchCount: 0,
      },
    ],
    ...over,
  };
}

// ---------------------------------------------------------------------------
// 1. Feature-Flags & Kill-Switch Gate Tests
// ---------------------------------------------------------------------------

test('1. clean feature flag registry with permanent kill-switch passes with 0 findings', () => {
  const res = auditFeatureFlags(cleanFlagsInput());
  assert.equal(res.ok, true);
  assert.deepEqual(res.findings, []);
  assert.deepEqual(res.warnings, []);
  assert.equal(res.checked, 5);
});

test('2. stale feature flag past removeBy fails closed with FLAG_STALE_REMOVE_BY', () => {
  const res = auditFeatureFlags(
    cleanFlagsInput({
      flags: [
        {
          name: 'old_promo_banner',
          kind: 'release',
          defaultValue: false,
          owner: '@team/growth',
          createdAt: '2026-11-01',
          removeBy: '2026-12-01',
        },
      ],
      codeReferences: [],
    }),
  );
  assert.equal(res.ok, false);
  assert.deepEqual(
    res.findings.map((f) => f.code),
    ['FLAG_STALE_REMOVE_BY'],
  );
});

test('3. stale feature flag older than maxAgeDays (90d) fails closed with FLAG_STALE_MAX_AGE', () => {
  const res = auditFeatureFlags(
    cleanFlagsInput({
      flags: [
        {
          name: 'legacy_search_path',
          kind: 'release',
          defaultValue: false,
          owner: '@team/search',
          createdAt: '2026-08-01',
        },
      ],
      codeReferences: [],
    }),
  );
  assert.equal(res.ok, false);
  assert.deepEqual(
    res.findings.map((f) => f.code),
    ['FLAG_STALE_MAX_AGE'],
  );
});

test('4. permanent kind="kill-switch" flag > 365 days old stays green', () => {
  const res = auditFeatureFlags({
    nowIso: NOW,
    flags: [
      {
        name: 'ks_global_webhooks',
        kind: 'kill-switch',
        defaultValue: false,
        owner: '@team/platform',
        createdAt: '2023-01-01',
      },
    ],
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.findings, []);
});

test('5. undeclared orphan code flag fails closed via explicit refs and source scanner', () => {
  const extracted = extractFlagReferencesFromSource([
    {
      path: 'src/billing/charge.ts',
      content: [
        '// isFeatureEnabled("commented_ignored_flag")',
        'if (isFeatureEnabled("checkout_v2") && flags.isEnabled("ghost_orphan_flag")) {',
        '  runCharge();',
        '}',
      ].join('\n'),
    },
  ]);
  assert.equal(extracted.length, 2);

  const res = auditFeatureFlags(cleanFlagsInput({ codeReferences: extracted }));
  assert.equal(res.ok, false);
  assert.deepEqual(
    res.findings.map((f) => [f.code, f.subject]),
    [['FLAG_UNDECLARED_IN_REGISTRY', 'ghost_orphan_flag']],
  );
});

test('6. missing safe defaultValue and missing owner fail closed', () => {
  const res = auditFeatureFlags({
    nowIso: NOW,
    flags: [
      {
        name: 'unsafe_flag',
        kind: 'release',
        createdAt: '2026-12-10',
      },
      {
        name: 'nan_default_flag',
        kind: 'release',
        defaultValue: Number.NaN,
        owner: '   ',
        createdAt: '2026-12-10',
      },
    ],
  });
  assert.equal(res.ok, false);
  assert.deepEqual(
    res.findings.map((f) => [f.subject, f.code]),
    [
      ['unsafe_flag', 'FLAG_MISSING_DEFAULT'],
      ['unsafe_flag', 'FLAG_MISSING_OWNER'],
      ['nan_default_flag', 'FLAG_MISSING_DEFAULT'],
      ['nan_default_flag', 'FLAG_MISSING_OWNER'],
    ],
  );
});

test('7. high-risk payment/auth/external-write rollouts without valid kill-switch fail closed', () => {
  const res = auditFeatureFlags({
    nowIso: NOW,
    flags: [
      {
        name: 'stripe_instant_payout',
        kind: 'release',
        defaultValue: false,
        owner: '@team/payments',
        createdAt: '2026-12-15',
        domains: ['payment'],
      },
      {
        name: 'oidc_passkey_login',
        kind: 'release',
        defaultValue: false,
        owner: '@team/auth',
        createdAt: '2026-12-15',
        domains: ['auth'],
        killSwitch: 'not_a_kill_switch',
      },
      {
        name: 'not_a_kill_switch',
        kind: 'release',
        defaultValue: false,
        owner: '@team/auth',
        createdAt: '2026-12-15',
      },
      {
        name: 'webhook_fanout_v3',
        kind: 'release',
        defaultValue: false,
        owner: '@team/integrations',
        createdAt: '2026-12-15',
        domains: ['external-write'],
      },
    ],
  });
  assert.equal(res.ok, false);
  assert.deepEqual(
    res.findings.map((f) => [f.subject, f.code]),
    [
      ['stripe_instant_payout', 'FLAG_MISSING_KILL_SWITCH'],
      ['oidc_passkey_login', 'FLAG_MISSING_KILL_SWITCH'],
      ['webhook_fanout_v3', 'FLAG_MISSING_KILL_SWITCH'],
    ],
  );
});

test('8. non-kill-switch flag without lifecycle dates, duplicate flag, and invalid clock fail closed', () => {
  const missingDate = auditFeatureFlags({
    nowIso: NOW,
    flags: [
      { name: 'forever_flag', kind: 'release', defaultValue: false, owner: '@team/core' },
      { name: 'forever_flag', kind: 'release', defaultValue: false, owner: '@team/core' },
    ],
  });
  assert.equal(missingDate.ok, false);
  assert.deepEqual(
    missingDate.findings.map((f) => f.code),
    ['FLAG_DUPLICATE_NAME', 'FLAG_MISSING_LIFECYCLE_DATE'],
  );

  const badClock = auditFeatureFlags(cleanFlagsInput({ nowIso: '2026-13-45' }));
  assert.equal(badClock.ok, false);
  assert.deepEqual(
    badClock.findings.map((f) => f.code),
    ['FLAG_INVALID_CLOCK'],
  );
});

// ---------------------------------------------------------------------------
// 2. Fork-Upkeep & Upstream Divergence Gate Tests
// ---------------------------------------------------------------------------

test('9. clean fork manifest (fork.json & SOURCES.json shapes) passes with 0 findings', () => {
  const res = auditForkUpkeep(cleanForksInput());
  assert.equal(res.ok, true);
  assert.deepEqual(res.findings, []);
  assert.equal(res.checked, 2);

  const fromSources = parseForkManifest(
    JSON.stringify({
      sources: [
        {
          id: 'tiny-router',
          commit: 'abcdef1234567',
          license: 'Apache-2.0',
          commitsBehind: 2,
          securityPatchesBehind: 0,
          syncedAt: '2026-12-10',
          localPatches: 1,
          patchRationale: 'Zero-alloc query string decoding',
        },
      ],
    }),
  );
  const res2 = auditForkUpkeep({ nowIso: NOW, forks: fromSources });
  assert.equal(res2.ok, true);
  assert.deepEqual(res2.findings, []);
});

test('10. unpatched fork behind security patches or > maxCommitsBehind fails closed', () => {
  const res = auditForkUpkeep({
    nowIso: NOW,
    maxCommitsBehind: 25,
    forks: [
      {
        name: 'stale-http-lib',
        upstreamSha: '1234567890abcdef',
        spdx: 'MIT',
        commitsBehind: 42,
        securityPatchesBehind: 2,
        lastSyncedAt: '2026-12-01',
        patchCount: 0,
      },
    ],
  });
  assert.equal(res.ok, false);
  assert.deepEqual(
    res.findings.map((f) => f.code),
    ['FORK_SECURITY_PATCH_BEHIND', 'FORK_COMMITS_BEHIND'],
  );
});

test('11. fork stale past maxDaysStale or missing sync date fails closed', () => {
  const res = auditForkUpkeep({
    nowIso: NOW,
    maxDaysStale: 90,
    forks: [
      {
        name: 'old-vendor-a',
        upstreamSha: 'abcdef1234',
        spdx: 'BSD-3-Clause',
        commitsBehind: 3,
        lastSyncedAt: '2026-07-01',
      },
      {
        name: 'unsynced-vendor-b',
        upstreamSha: 'abcdef1234',
        spdx: 'ISC',
        commitsBehind: 0,
      },
    ],
  });
  assert.equal(res.ok, false);
  assert.deepEqual(
    res.findings.map((f) => [f.subject, f.code]),
    [
      ['old-vendor-a', 'FORK_STALE_SYNC'],
      ['unsynced-vendor-b', 'FORK_STALE_SYNC'],
    ],
  );
});

test('12. fork missing upstreamSha or using non-permissive SPDX license fails closed', () => {
  const res = auditForkUpkeep({
    nowIso: NOW,
    forks: [
      {
        name: 'no-sha-copyleft',
        upstreamSha: 'main',
        spdx: 'GPL-3.0-only',
        lastSyncedAt: '2026-12-15',
      },
      {
        name: 'agpl-compound',
        upstreamSha: '0123456789ab',
        spdx: 'MIT AND AGPL-3.0-only',
        lastSyncedAt: '2026-12-15',
      },
      {
        name: 'unlicensed-fork',
        upstreamSha: '0123456789ab',
        lastSyncedAt: '2026-12-15',
      },
    ],
  });
  assert.equal(res.ok, false);
  assert.deepEqual(
    res.findings.map((f) => [f.subject, f.code]),
    [
      ['no-sha-copyleft', 'FORK_MISSING_UPSTREAM_SHA'],
      ['no-sha-copyleft', 'FORK_DISALLOWED_LICENSE'],
      ['agpl-compound', 'FORK_DISALLOWED_LICENSE'],
      ['unlicensed-fork', 'FORK_DISALLOWED_LICENSE'],
    ],
  );
});

test('13. fork with unrecorded local patches (patchCount > 0 without rationale) fails closed', () => {
  const res = auditForkUpkeep({
    nowIso: NOW,
    forks: [
      {
        name: 'mystery-patched-fork',
        upstreamSha: 'cafebabe1234',
        spdx: 'MIT',
        commitsBehind: 1,
        lastSyncedAt: '2026-12-20',
        patchCount: 3,
        rationale: '   ',
      },
    ],
  });
  assert.equal(res.ok, false);
  assert.deepEqual(
    res.findings.map((f) => f.code),
    ['FORK_UNRECORDED_PATCHES'],
  );
});

// ---------------------------------------------------------------------------
// 3. Runtime & Dependency End-of-Life Gate Tests
// ---------------------------------------------------------------------------

test('14. EOL runtimes (Node 18, Python 3.9, Postgres 13, Ubuntu 20.04) fail closed from repo configs', () => {
  const files = [
    { path: 'package.json', content: JSON.stringify({ name: 'legacy-app', engines: { node: '>=18.0.0' } }) },
    { path: '.nvmrc', content: 'v18.20.4\n' },
    { path: 'pyproject.toml', content: '[project]\nname = "legacy"\nrequires-python = ">=3.9,<3.14"\n' },
    {
      path: '.github/workflows/ci.yml',
      content: [
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-20.04',
        '    services:',
        '      db:',
        '        image: postgres:13-alpine',
        '    steps:',
        '      - uses: actions/setup-node@v4',
        '        with:',
        '          node-version: "18"',
        '      - uses: actions/setup-python@v5',
        '        with:',
        '          python-version: "3.9"',
      ].join('\n'),
    },
  ];
  const res = auditRuntimeEol({ nowIso: NOW, files });
  assert.equal(res.ok, false);
  assert.equal(res.checked, 7);
  assert.equal(res.findings.length, 7);
  for (const finding of res.findings) {
    assert.equal(finding.code, 'EOL_REACHED');
  }
  const subjects = res.findings.map((f) => f.subject).join('\n');
  assert.match(subjects, /node:18/);
  assert.match(subjects, /python:3\.9/);
  assert.match(subjects, /postgres:13/);
  assert.match(subjects, /ubuntu:20\.04/);
});

test('15. clean modern runtimes (Node 24, Python 3.14, Postgres 16, Ubuntu 24.04) pass with 0 findings', () => {
  const files = [
    { path: 'package.json', content: JSON.stringify({ name: 'modern-app', engines: { node: '>=24.0.0 <25' } }) },
    { path: '.nvmrc', content: 'v24.1.0\n' },
    { path: 'pyproject.toml', content: '[project]\nname = "modern"\nrequires-python = ">=3.14,<3.16"\n' },
    {
      path: '.github/workflows/ci.yml',
      content: [
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-24.04',
        '    services:',
        '      db:',
        '        image: postgres:16-alpine',
        '    steps:',
        '      - uses: actions/setup-node@v4',
        '        with:',
        '          node-version: "24"',
        '      - uses: actions/setup-python@v5',
        '        with:',
        '          python-version: "3.14"',
      ].join('\n'),
    },
  ];
  const extracted = extractRuntimeObservationsFromFiles(files);
  assert.equal(extracted.length, 7);

  const res = auditRuntimeEol({ nowIso: NOW, files });
  assert.equal(res.ok, true);
  assert.deepEqual(res.findings, []);
  assert.deepEqual(res.warnings, []);
});

test('16. EOL within warnDays (90d) fails closed without migration ticket and warns with ticket', () => {
  // Node 22 EOL is 2027-04-30; 2027-03-01 is 60 days prior (<= 90d warnDays).
  const withoutTicket = auditRuntimeEol({
    nowIso: '2027-03-01',
    files: [{ path: '.nvmrc', content: '22\n' }],
    warnDays: 90,
  });
  assert.equal(withoutTicket.ok, false);
  assert.deepEqual(
    withoutTicket.findings.map((f) => f.code),
    ['EOL_APPROACHING_NO_TICKET'],
  );

  const withTicket = auditRuntimeEol({
    nowIso: '2027-03-01',
    files: [{ path: '.nvmrc', content: '22\n' }],
    warnDays: 90,
    migrationTickets: { 'node:22': 'PLAT-808' },
  });
  assert.equal(withTicket.ok, true);
  assert.deepEqual(withTicket.findings, []);
  assert.deepEqual(
    withTicket.warnings.map((w) => w.code),
    ['EOL_APPROACHING_WITH_TICKET'],
  );
  assert.match(withTicket.warnings[0]?.message ?? '', /PLAT-808/);
});

test('17. custom EOL calendar entries and strictUnknown are enforced deterministically', () => {
  const res = auditRuntimeEol({
    nowIso: NOW,
    observations: [
      { runtime: 'redis', cycle: '6.2', source: 'compose.yml' },
      { runtime: 'bun', cycle: '99', source: 'Dockerfile' },
    ],
    customCalendar: [{ runtime: 'redis', cycle: '6.2', eolDate: '2026-06-30' }],
    strictUnknown: true,
  });
  assert.equal(res.ok, false);
  assert.deepEqual(
    res.findings.map((f) => [f.code, f.subject]),
    [
      ['EOL_REACHED', 'redis:6.2 (compose.yml)'],
      ['EOL_UNKNOWN_VERSION', 'bun:99 (Dockerfile)'],
    ],
  );

  const badPkg = auditRuntimeEol({
    nowIso: NOW,
    files: [{ path: 'package.json', content: '{not-valid-json' }],
  });
  assert.equal(badPkg.ok, false);
  assert.deepEqual(
    badPkg.findings.map((f) => f.code),
    ['EOL_INVALID_CONFIG'],
  );
});

// ---------------------------------------------------------------------------
// 4. Combined Orchestrator & CLI Subprocess Tests (Exit Codes 0 / 1 / 2)
// ---------------------------------------------------------------------------

test('18. combined auditReleaseLifecycle produces siso.release-lifecycle/1 report', () => {
  const cleanReport = auditReleaseLifecycle({
    nowIso: NOW,
    featureFlags: { flags: cleanFlagsInput().flags, codeReferences: cleanFlagsInput().codeReferences ?? [] },
    forkUpkeep: { forks: cleanForksInput().forks },
    runtimeEol: {
      observations: [
        { runtime: 'node', cycle: '24', source: 'package.json' },
        { runtime: 'python', cycle: '3.14', source: 'pyproject.toml' },
        { runtime: 'postgres', cycle: '16', source: 'compose.yml' },
      ],
    },
  });
  assert.equal(cleanReport.schema, RELEASE_LIFECYCLE_SCHEMA);
  assert.equal(cleanReport.ok, true);
  assert.equal(cleanReport.verdict, 'ALLOW');
  assert.deepEqual(cleanReport.summary, {
    errors: 0,
    warnings: 0,
    featureFlagsChecked: 5,
    forksChecked: 2,
    runtimesChecked: 3,
  });
});

test('19. CLI exit 0 (ALLOW) on clean repo + flags + forks and writes --out receipt', () => {
  withTempDir((dir) => {
    const repoDir = join(dir, 'repo');
    mkdirSync(join(repoDir, '.github', 'workflows'), { recursive: true });
    mkdirSync(join(repoDir, 'src'), { recursive: true });
    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ engines: { node: '>=24.0.0' } }));
    writeFileSync(join(repoDir, 'pyproject.toml'), 'requires-python = ">=3.14"\n');
    writeFileSync(join(repoDir, 'docker-compose.yml'), 'services:\n  db:\n    image: postgres:16-alpine\n');
    writeFileSync(join(repoDir, 'src', 'app.ts'), 'export const on = isFeatureEnabled("checkout_v2");\n');

    const flagsPath = join(dir, 'flags.json');
    const forksPath = join(dir, 'SOURCES.json');
    const outPath = join(dir, 'receipt.json');
    writeFileSync(flagsPath, JSON.stringify({ flags: cleanFlagsInput().flags }));
    writeFileSync(forksPath, JSON.stringify({ forks: cleanForksInput().forks }));

    const res = runCliProc(CLI_PATH, [
      '--repo',
      repoDir,
      '--flags',
      flagsPath,
      '--scan-code',
      join(repoDir, 'src'),
      '--forks',
      forksPath,
      '--now',
      NOW,
      '--json',
      '--out',
      outPath,
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(existsSync(outPath), true);
    const report = JSON.parse(res.stdout) as ReleaseLifecycleReport;
    assert.equal(report.schema, RELEASE_LIFECYCLE_SCHEMA);
    assert.equal(report.verdict, 'ALLOW');
    assert.equal(report.summary.errors, 0);
    assert.equal(JSON.parse(readFileSync(outPath, 'utf8')).verdict, 'ALLOW');
  });
});

test('20. CLI exit 1 (BLOCK) on planted stale flag, unpatched fork, undeclared code ref, and Node 18 EOL', () => {
  withTempDir((dir) => {
    const repoDir = join(dir, 'bad-repo');
    mkdirSync(join(repoDir, 'src'), { recursive: true });
    writeFileSync(join(repoDir, '.nvmrc'), '18.20.4\n');
    writeFileSync(join(repoDir, 'src', 'pay.ts'), 'if (isFeatureEnabled("undeclared_pay_flag")) {}\n');

    const flagsPath = join(dir, 'flags.json');
    const forksPath = join(dir, 'fork.json');
    writeFileSync(
      flagsPath,
      JSON.stringify({
        flags: [
          {
            name: 'expired_flag',
            kind: 'release',
            defaultValue: false,
            owner: '@team/core',
            removeBy: '2026-01-01',
          },
        ],
      }),
    );
    writeFileSync(
      forksPath,
      JSON.stringify({
        forks: [
          {
            name: 'bad-fork',
            upstreamSha: 'abcdef1234',
            spdx: 'MIT',
            securityPatchesBehind: 1,
            lastSyncedAt: '2026-12-01',
          },
        ],
      }),
    );

    const res = runCliProc(CLI_PATH, [
      '--repo',
      repoDir,
      '--flags',
      flagsPath,
      '--scan-code',
      join(repoDir, 'src'),
      '--forks',
      forksPath,
      '--now',
      NOW,
      '--json',
    ]);
    assert.equal(res.status, 1);
    const report = JSON.parse(res.stdout) as ReleaseLifecycleReport;
    assert.equal(report.verdict, 'BLOCK');
    const codes = new Set(report.findings.map((f) => f.code));
    assert.equal(codes.has('FLAG_STALE_REMOVE_BY'), true);
    assert.equal(codes.has('FLAG_UNDECLARED_IN_REGISTRY'), true);
    assert.equal(codes.has('FORK_SECURITY_PATCH_BEHIND'), true);
    assert.equal(codes.has('EOL_REACHED'), true);
  });
});

test('21. CLI exit 2 on usage / invalid inputs and exit 0 on --help', () => {
  const helpRes = runCliProc(CLI_PATH, ['--help']);
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /Usage: siso-lifecycle-gate/);

  const noArgs = runCliProc(CLI_PATH, []);
  assert.equal(noArgs.status, 2);

  const badFlag = runCliProc(CLI_PATH, ['--not-a-real-flag']);
  assert.equal(badFlag.status, 2);

  const badClock = runCliProc(CLI_PATH, ['--repo', HERE, '--now', 'not-a-date']);
  assert.equal(badClock.status, 2);

  const missingFile = runCliProc(CLI_PATH, ['--flags', join(HERE, 'does-not-exist.json')]);
  assert.equal(missingFile.status, 2);
});

test('22. bin/siso-kit.ts lifecycle subcommand dispatches cleanly (exit 0 / 1)', () => {
  const helpRes = runCliProc(KIT_BIN_PATH, ['lifecycle', '--help']);
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /Usage: siso-lifecycle-gate/);

  withTempDir((dir) => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ engines: { node: '>=24.0.0' } }));
    const okRes = runCliProc(KIT_BIN_PATH, ['lifecycle', '--repo', dir, '--now', NOW]);
    assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);
    assert.match(okRes.stdout, /LIFECYCLE GATE: ALLOW/);

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ engines: { node: '>=18.0.0' } }));
    const failRes = runCliProc(KIT_BIN_PATH, ['lifecycle', '--repo', dir, '--now', NOW]);
    assert.equal(failRes.status, 1);
    assert.match(failRes.stdout, /LIFECYCLE GATE: BLOCK/);
  });
});
