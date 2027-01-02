import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseJson } from '../contract/contract.api.ts';
import { makeTmp } from '../../test-support/support.ts';
import {
  diffLiveAuditReceipts, evaluateLiveAudit, exitCodeForReceipt, filterManifestByHost, formatLiveAuditTable,
  LIVE_AUDIT_SCHEMA, parseLiveAuditArgs, parseLiveAuditManifest, redactAuditText, resolveSshTarget, runLiveAuditCli,
  SAMPLE_LIVE_ESTATE_MANIFEST,
  type EdgeProbeSnapshot, type HostProbeSnapshot,
} from './index.ts';

const GIB = 1024 ** 3;
const NOW = Date.parse('2027-01-02T00:00:00Z');

function healthyHostSnap(name: string): HostProbeSnapshot {
  return {
    name,
    reachable: true,
    elapsedMs: 420,
    hostRamBytes: 16 * GIB,
    ramAvailableBytes: 11 * GIB,
    diskUsedPct: 40,
    swapUsedPct: 1,
    zombieCount: 0,
    oomKills7d: 0,
    oomKills14d: 0,
    idleBrowserProcCount: 4,
    idleBrowserRssBytes: Math.round(0.8 * GIB),
    slices: [{ name: 'app-live.slice', memoryCurrentBytes: 2 * GIB, memoryHighBytes: 9 * GIB, memoryMaxBytes: 10 * GIB }],
    failedSystemUnits: [],
    failedUserUnits: [],
    timers: [],
    releaseDirCounts: { '/opt/app/releases': 4, '/srv/app/releases': 4 },
    exitedContainers: 0,
    staleCaddyBackupCount: 0,
    pg: {
      ok: true,
      archiveMode: 'on',
      walLevel: 'replica',
      maxConnections: 400,
      sharedBuffersMb: 1024,
      activeConnections: 2,
      idleConnections: 20,
      archiverFailedCount: 0,
    },
    backups: {
      backupAgeHours: 6,
      backupResult: 'success',
      doctorResult: 'success',
      restoreDrillAgeDays: 2,
      restoreDrillResult: 'success',
      deadmanStatus: 'configured',
    },
    security: {
      ufwActive: true,
      sshRateLimited: true,
      sshPasswordAuth: false,
      sshPermitRootLogin: 'prohibit-password',
      listeners: [
        { address: '0.0.0.0', port: 443, process: 'caddy' },
        { address: '127.0.0.1', port: 5432, process: 'postgres' },
      ],
      lockFiles: { '/etc/app/live-manual': true, '/etc/app/live-hold': true },
      envDistDrift: false,
    },
    logs: {
      topRepeatedLines24h: [{ source: 'app-api.service', count: 25, sample: 'normal retry' }],
      intentional401Configs: [],
      deadUpstreamHits: [],
      stockHits: [],
    },
  };
}

function healthyEdgeSnap(hostname: string, path = '/'): EdgeProbeSnapshot {
  return {
    hostname,
    path,
    dnsResolved: true,
    dnsRecordCount: 2,
    tlsOk: true,
    certDaysRemaining: 65,
    certIssuer: 'LE',
    httpStatus: 200,
    latencyMs: 140,
    location: null,
    headers: {
      'strict-transport-security': 'max-age=31536000; includeSubDomains',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'content-security-policy': "default-src 'self'",
    },
  };
}

test('SAMPLE_LIVE_ESTATE_MANIFEST parses cleanly and rejects malformed manifests', () => {
  const parsed = parseLiveAuditManifest(SAMPLE_LIVE_ESTATE_MANIFEST);
  assert.equal(parsed.estate, 'sample-prod-estate');
  assert.equal(parsed.hosts.length, 2);
  assert.equal(parsed.edge.length, 2);

  assert.throws(() => parseLiveAuditManifest({}), /expected schema/);
  assert.throws(() => parseLiveAuditManifest({ schema: 'siso.live-estate/1', estate: 'x', hosts: [], edge: [] }), /at least one/);
  assert.equal(filterManifestByHost(parsed, 'edge-us-box').hosts.length, 1);
  assert.throws(() => filterManifestByHost(parsed, 'missing-box'), /not found/);
});

test('resolveSshTarget resolves plain aliases and env: variables fail-closed', () => {
  assert.equal(resolveSshTarget('core-eu-vps', {}), 'core-eu-vps');
  assert.equal(resolveSshTarget('env:MY_BOX_SSH', { MY_BOX_SSH: 'ops-alias' }), 'ops-alias');
  assert.throws(() => resolveSshTarget('env:MY_BOX_SSH', {}), /unset/);
  assert.throws(() => resolveSshTarget('env:bad-name', {}), /invalid env sshTarget/);
});

test('redactAuditText scrubs secrets, emails, and non-loopback IPs while keeping loopback/wildcard labels', () => {
  const sampleCred = ['Bear', 'er ', 'dummy_redacted_val_123456'].join('');
  const sampleKey = ['api', '_key=', 'sample_val_987654'].join('');
  const dirty = `${sampleCred} from 203.0.113.42 user ops@corp.test ${sampleKey} on 127.0.0.1 and 0.0.0.0`;
  const clean = redactAuditText(dirty);
  assert.doesNotMatch(clean, /dummy_redacted_val/);
  assert.doesNotMatch(clean, /203\.0\.113\.42/);
  assert.doesNotMatch(clean, /ops@corp\.test/);
  assert.doesNotMatch(clean, /sample_val_987654/);
  assert.match(clean, /127\.0\.0\.1/);
  assert.match(clean, /0\.0\.0\.0/);
  assert.match(clean, /\[ip\]/);
  assert.match(clean, /\[email\]/);
  assert.match(clean, /\[secret\]/);
});

test('evaluateLiveAudit passes GREEN when all 6 layers are healthy', () => {
  const receipt = evaluateLiveAudit(
    SAMPLE_LIVE_ESTATE_MANIFEST,
    [healthyHostSnap('edge-us-box'), healthyHostSnap('core-eu-vps')],
    [healthyEdgeSnap('app.example.com'), healthyEdgeSnap('portal.example.com')],
    NOW,
  );
  assert.equal(receipt.schema, LIVE_AUDIT_SCHEMA);
  assert.equal(receipt.status, 'GREEN');
  assert.equal(receipt.summary.failCount, 0);
  assert.equal(receipt.summary.warnCount, 0);
  assert.equal(exitCodeForReceipt(receipt, true), 0);
  assert.match(receipt.digestSha256, /^[0-9a-f]{64}$/);
});

test('evaluateLiveAudit catches all 6 real production failure classes and supports --diff', () => {
  const brokenUs: HostProbeSnapshot = {
    ...healthyHostSnap('edge-us-box'),
    hostRamBytes: Math.round(7.6 * GIB),
    oomKills7d: 25,
    idleBrowserRssBytes: Math.round(2.01 * GIB),
    idleBrowserProcCount: 48,
    slices: [{ name: 'app-umbrella.slice', memoryCurrentBytes: 3 * GIB, memoryHighBytes: Math.round(6.8 * GIB), memoryMaxBytes: Math.round(7.2 * GIB) }],
    releaseDirCounts: { '/opt/app/releases': 33 },
    pg: {
      ok: true,
      archiveMode: 'off',
      walLevel: 'replica',
      maxConnections: 100,
      sharedBuffersMb: 128,
      activeConnections: 1,
      idleConnections: 36,
      archiverFailedCount: 0,
    },
    backups: {
      backupAgeHours: 5,
      backupResult: 'success',
      doctorResult: 'success',
      restoreDrillAgeDays: 1,
      restoreDrillResult: 'success',
      deadmanStatus: 'not_configured',
    },
    security: {
      ufwActive: true,
      sshRateLimited: true,
      sshPasswordAuth: false,
      sshPermitRootLogin: 'prohibit-password',
      listeners: [
        { address: '::', port: 5900, process: 'x11vnc' },
        { address: '0.0.0.0', port: 18081, process: 'ome' },
      ],
      lockFiles: { '/etc/app/live-manual': true, '/etc/app/live-hold': true },
      envDistDrift: false,
    },
    logs: {
      topRepeatedLines24h: [{ source: 'app-media.service', count: 1461, sample: 'HTTP 401 Authorization is required' }],
      intentional401Configs: ['/etc/app/uptime-pager.json'],
      deadUpstreamHits: [],
      stockHits: [],
    },
  };
  const brokenEu: HostProbeSnapshot = {
    ...healthyHostSnap('core-eu-vps'),
    failedUserUnits: ['hub-sync.service', 'dev-real-restore.service'],
    releaseDirCounts: { '/srv/app/releases': 47 },
    exitedContainers: 31,
    staleCaddyBackupCount: 30,
    security: {
      ufwActive: true,
      sshRateLimited: false,
      sshPasswordAuth: false,
      sshPermitRootLogin: 'prohibit-password',
      listeners: [],
      lockFiles: { '/etc/app/live-manual': true, '/etc/app/live-hold': true },
      envDistDrift: false,
    },
    logs: {
      topRepeatedLines24h: [{ source: 'docker:legacy-pager', count: 57600, sample: 'keeper-stuck' }],
      intentional401Configs: [],
      deadUpstreamHits: [{ source: 'app-door-watch.service', count: 1440, sample: 'upstream :8795 refused' }],
      stockHits: [{
        unit: 'app-stock-watch.service',
        label: 'clean-ip-stock',
        matchedPattern: '0 addresses clean',
        sample: '0 addresses clean for a new model',
      }],
    },
  };
  const brokenPortal: EdgeProbeSnapshot = {
    ...healthyEdgeSnap('portal.example.com'),
    headers: {},
    certDaysRemaining: 25,
  };

  const curr = evaluateLiveAudit(
    SAMPLE_LIVE_ESTATE_MANIFEST,
    [brokenUs, brokenEu],
    [healthyEdgeSnap('app.example.com'), brokenPortal],
    NOW,
  );
  assert.equal(curr.status, 'RED');
  assert.equal(exitCodeForReceipt(curr, false), 1);

  const codes = new Set(curr.findings.map((f) => f.code));
  assert.ok(codes.has('OOM_KILLS_7D'));
  assert.ok(codes.has('CGROUP_OVERCOMMIT:app-umbrella.slice'));
  assert.ok(codes.has('IDLE_BROWSER_RSS_HIGH'));
  assert.ok(codes.has('FAILED_USER_UNIT:hub-sync.service'));
  assert.ok(codes.has('RELEASE_DIR_BLOAT:/srv/app/releases'));
  assert.ok(codes.has('EXITED_CONTAINERS_HIGH'));
  assert.ok(codes.has('STALE_CADDYFILE_BAK'));
  assert.ok(codes.has('PG_PITR_DRIFT'));
  assert.ok(codes.has('PG_MAX_CONN_LOW'));
  assert.ok(codes.has('PG_SHARED_BUFFERS_LOW'));
  assert.ok(codes.has('BACKUP_DEADMAN_UNCONFIGURED'));
  assert.ok(codes.has('WILDCARD_SOCKET_BIND'));
  assert.ok(codes.has('SSH_NO_UFW_LIMIT'));
  assert.ok(codes.has('MISSING_SECURITY_HEADERS'));
  assert.ok(codes.has('CERT_EXPIRY_SOON'));
  assert.ok(codes.has('LOG_NOISE_FLOOD:app-media.service'));
  assert.ok(codes.has('INTENTIONAL_401_PROBE:/etc/app/uptime-pager.json'));
  assert.ok(codes.has('DEAD_UPSTREAM_POLL:app-door-watch.service'));
  assert.ok(codes.has('STOCK_DEPLETED:app-stock-watch.service'));

  const baseline = evaluateLiveAudit(
    SAMPLE_LIVE_ESTATE_MANIFEST,
    [healthyHostSnap('edge-us-box'), healthyHostSnap('core-eu-vps')],
    [healthyEdgeSnap('app.example.com'), healthyEdgeSnap('portal.example.com')],
    NOW - 86_400_000,
  );
  const diff = diffLiveAuditReceipts(baseline, curr);
  assert.equal(diff.previousStatus, 'GREEN');
  assert.equal(diff.currentStatus, 'RED');
  assert.ok(diff.newFailures.length >= 4);
  assert.ok(diff.newWarnings.length >= 8);
  assert.equal(diff.resolvedFailures.length, 0);

  const table = formatLiveAuditTable(curr, diff);
  assert.match(table, /AUDIT OS \[RED\]/);
  assert.match(table, /PG_PITR_DRIFT/);
  assert.match(table, /DIFF \(GREEN -> RED\)/);
});

test('unreachable host fails closed with exit code 4', () => {
  const receipt = evaluateLiveAudit(
    SAMPLE_LIVE_ESTATE_MANIFEST,
    [{ ...healthyHostSnap('edge-us-box'), reachable: false, error: 'ssh timeout' }, healthyHostSnap('core-eu-vps')],
    [healthyEdgeSnap('app.example.com'), healthyEdgeSnap('portal.example.com')],
    NOW,
  );
  assert.equal(receipt.status, 'RED');
  assert.deepEqual(receipt.unreachableHosts, ['edge-us-box']);
  assert.equal(exitCodeForReceipt(receipt, false), 4);
});

test('runLiveAuditCli supports --manifest, --json, --diff, --strict, and --host', async (t) => {
  const dir = makeTmp(t);
  const manifestPath = join(dir, 'estate.json');
  const prevPath = join(dir, 'prev.json');
  writeFileSync(manifestPath, JSON.stringify(SAMPLE_LIVE_ESTATE_MANIFEST));

  const prevReceipt = evaluateLiveAudit(
    SAMPLE_LIVE_ESTATE_MANIFEST,
    [healthyHostSnap('edge-us-box'), healthyHostSnap('core-eu-vps')],
    [healthyEdgeSnap('app.example.com'), healthyEdgeSnap('portal.example.com')],
    NOW - 3_600_000,
  );
  writeFileSync(prevPath, JSON.stringify(prevReceipt));

  let stdout = '';
  const code = await runLiveAuditCli(
    ['--manifest', manifestPath, '--json', '--diff', prevPath, '--strict'],
    {
      nowMs: NOW,
      collect: async () => ({
        hosts: [healthyHostSnap('edge-us-box'), healthyHostSnap('core-eu-vps')],
        edge: [healthyEdgeSnap('app.example.com'), { ...healthyEdgeSnap('portal.example.com'), headers: {} }],
      }),
      writeOut: (s) => { stdout += s; },
      writeErr: () => {},
    },
  );
  // Missing headers on portal => AMBER => exit 1 under --strict
  assert.equal(code, 1);
  const out = parseJson(stdout) as { status: string; diff: { newWarnings: unknown[] } };
  assert.equal(out.status, 'AMBER');
  assert.equal(out.diff.newWarnings.length, 1);

  assert.equal(parseLiveAuditArgs(['--help']).help, true);
  assert.throws(() => parseLiveAuditArgs(['--bogus']), /unknown flag/);
});
