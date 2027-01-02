import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseJson } from '../contract/contract.api.ts';
import { makeTmp } from '../../test-support/support.ts';
import {
  diffLiveAuditReceipts, evaluateLiveAudit, exitCodeForReceipt, filterManifestByHost, formatLiveAuditTable,
  LIVE_AUDIT_SCHEMA, LIVE_AUDIT_USAGE, parseLiveAuditArgs, parseLiveAuditManifest, redactAuditText,
  redactEdgeSnapshot, redactHostSnapshot, resolveSshTarget, runLiveAudit, runLiveAuditCli,
  SAMPLE_LIVE_ESTATE_MANIFEST,
  type EdgeProbeSnapshot, type HostProbeSnapshot, type LiveAuditManifest,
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

test('SAMPLE_LIVE_ESTATE_MANIFEST preserves complete schema defaults and host/edge contracts', () => {
  assert.deepEqual(SAMPLE_LIVE_ESTATE_MANIFEST, {
    schema: 'siso.live-estate/1',
    estate: 'sample-prod-estate',
    hosts: [
      {
        name: 'edge-us-box',
        sshTarget: 'edge-us-box',
        checkUserUnits: false,
        cgroupSlices: ['app-live.slice', 'app-umbrella.slice'],
        maxCgroupRamRatio: 0.85,
        maxIdleBrowserRamRatio: 0.25,
        browserProcPattern: 'chrome|chromium',
        diskWarnPct: 65,
        diskFailPct: 80,
        swapFailPct: 80,
        releaseDirs: [{ path: '/opt/app/releases', maxCount: 10 }],
        pg: {
          dbName: 'app_prod',
          sudoUser: 'postgres',
          expectArchiveMode: 'on',
          minMaxConnections: 200,
          minSharedBuffersMb: 512,
          maxIdleConnRatio: 0.3,
        },
        backups: {
          backupUnit: 'app-backup.service',
          doctorUnit: 'app-doctor.service',
          restoreDrillUnit: 'app-restore-test.service',
          maxBackupAgeHours: 36,
          maxRestoreDrillDays: 14,
          requireDeadman: true,
          deadmanLogUnits: ['app-backup.service', 'app-doctor.service'],
        },
        security: {
          requireUfw: true,
          requireSshLimit: true,
          publicPorts: [22, 80, 443],
          lockFiles: ['/etc/app/live-manual', '/etc/app/live-hold'],
        },
        logs: {
          units: ['app-api.service', 'app-media.service'],
          noiseThreshold24h: 500,
          probeConfigPaths: ['/etc/app/uptime-pager.json'],
        },
      },
      {
        name: 'core-eu-vps',
        sshTarget: 'core-eu-vps',
        checkUserUnits: true,
        diskWarnPct: 65,
        diskFailPct: 80,
        releaseDirs: [{ path: '/srv/app/releases', maxCount: 10 }],
        caddyDir: '/etc/caddy',
        checkDocker: true,
        maxExitedContainers: 5,
        security: {
          requireUfw: true,
          requireSshLimit: true,
          publicPorts: [22, 80, 443],
          lockFiles: ['/etc/app/live-manual', '/etc/app/live-hold'],
        },
        logs: {
          userUnits: ['app-stock-watch.service', 'app-door-watch.service'],
          noiseThreshold24h: 500,
          deadUpstreamUnits: ['app-door-watch.service'],
          stockUnits: [
            {
              unit: 'app-stock-watch.service',
              userUnit: true,
              label: 'clean-ip-stock',
              failPatterns: ['0 addresses clean', 'balance $0.'],
            },
          ],
        },
      },
    ],
    edge: [
      {
        hostname: 'app.example.com',
        path: '/',
        expectedStatus: 200,
        requireHsts: true,
        requireHstsIncludeSubDomains: true,
        requireNosniff: true,
        requireReferrerPolicy: true,
        requireCsp: true,
        certWarnDays: 30,
        certFailDays: 14,
      },
      {
        hostname: 'portal.example.com',
        path: '/',
        expectedStatus: 200,
        requireHsts: true,
        requireNosniff: true,
        requireReferrerPolicy: true,
        certWarnDays: 30,
        certFailDays: 14,
      },
    ],
  });

  const parsed = parseLiveAuditManifest(SAMPLE_LIVE_ESTATE_MANIFEST);
  assert.equal(parsed.estate, 'sample-prod-estate');
  assert.equal(parsed.hosts.length, 2);
  assert.equal(parsed.edge.length, 2);
});

test('parseLiveAuditManifest validates every host, nested policy, edge field, and error message', () => {
  // Top-level structure errors
  assert.throws(() => parseLiveAuditManifest(null), /JSON object/);
  assert.throws(() => parseLiveAuditManifest({}), /expected schema "siso\.live-estate\/1"/);
  assert.throws(() => parseLiveAuditManifest({ schema: 'siso.live-estate/1', estate: '   ' }), /manifest: estate must be a non-empty string/);
  assert.throws(() => parseLiveAuditManifest({ schema: 'siso.live-estate/1', estate: 'e', hosts: 'bad' }), /hosts must be an array/);
  assert.throws(() => parseLiveAuditManifest({ schema: 'siso.live-estate/1', estate: 'e', edge: 'bad' }), /edge must be an array/);
  assert.throws(() => parseLiveAuditManifest({ schema: 'siso.live-estate/1', estate: 'e', hosts: [], edge: [] }), /at least one/);
  assert.throws(() => parseLiveAuditManifest({ schema: 'siso.live-estate/1', estate: 'e', hosts: [null] }), /hosts\[0\] must be an object/);
  assert.throws(() => parseLiveAuditManifest({ schema: 'siso.live-estate/1', estate: 'e', edge: [null] }), /edge\[0\] must be an object/);

  // Omitting hosts or edge defaults to empty arrays when the other is populated
  const edgeOnly = parseLiveAuditManifest({
    schema: 'siso.live-estate/1',
    estate: '  edge-only  ',
    edge: [{
      hostname: '  a.example.com ',
      path: '/ok',
      expectedStatus: 301,
      expectedRedirectIncludes: '/next',
      requireHsts: false,
      requireHstsIncludeSubDomains: true,
      requireNosniff: false,
      requireReferrerPolicy: false,
      requireCsp: true,
      requireFrameOptions: true,
      certWarnDays: 20,
      certFailDays: 7,
      tlsOnly: true,
    }],
  });
  assert.equal(edgeOnly.estate, 'edge-only');
  assert.deepEqual(edgeOnly.hosts, []);
  assert.deepEqual(edgeOnly.edge[0], {
    hostname: 'a.example.com',
    path: '/ok',
    expectedStatus: 301,
    expectedRedirectIncludes: '/next',
    requireHsts: false,
    requireHstsIncludeSubDomains: true,
    requireNosniff: false,
    requireReferrerPolicy: false,
    requireCsp: true,
    requireFrameOptions: true,
    certWarnDays: 20,
    certFailDays: 7,
    tlsOnly: true,
  });

  // Full valid host parsing including timers, envDistDrift, pg options, backups, logs
  const hostOnly = parseLiveAuditManifest({
    schema: 'siso.live-estate/1',
    estate: 'host-only',
    hosts: [{
      name: '  box1  ',
      sshTarget: '  box1-ssh ',
      checkUserUnits: true,
      cgroupSlices: ['a.slice'],
      maxCgroupRamRatio: 0.8,
      maxIdleBrowserRamRatio: 0.2,
      browserProcPattern: 'chrome',
      diskWarnPct: 60,
      diskFailPct: 75,
      swapFailPct: 70,
      releaseDirs: [{ path: '/rel', maxCount: 5 }],
      caddyDir: '/etc/caddy',
      checkDocker: false,
      maxExitedContainers: 3,
      timers: [{ name: 't.timer', userUnit: true, maxStaleHours: 12 }],
      pg: {
        dbName: 'app',
        sudoUser: 'postgres',
        pgUser: 'ro',
        port: 5432,
        expectArchiveMode: 'always',
        minMaxConnections: 100,
        minSharedBuffersMb: 256,
        maxIdleConnRatio: 0.25,
      },
      backups: {
        backupUnit: 'b.service',
        doctorUnit: 'd.service',
        restoreDrillUnit: 'r.service',
        maxBackupAgeHours: 24,
        maxRestoreDrillDays: 7,
        requireDeadman: true,
        deadmanLogUnits: ['b.service'],
        userUnits: true,
      },
      security: {
        requireUfw: false,
        requireSshLimit: true,
        publicPorts: [22, 443],
        lockFiles: ['/lock'],
        envDistDrift: { envPath: '/e', distPath: '/d', envMarker: 'M1', distMarker: 'M2' },
      },
      logs: {
        units: ['u.service'],
        userUnits: ['uu.service'],
        containers: ['c1'],
        noiseThreshold24h: 250,
        probeConfigPaths: ['/p.json'],
        deadUpstreamUnits: ['du.service'],
        stockUnits: [{ unit: 's.service', userUnit: false, stateFile: '/s.json', failPatterns: ['empty'], label: 'lbl' }],
      },
    }],
  });
  assert.equal(hostOnly.hosts[0]?.name, 'box1');
  assert.equal(hostOnly.hosts[0]?.pg?.expectArchiveMode, 'always');
  assert.equal(hostOnly.hosts[0]?.pg?.pgUser, 'ro');
  assert.equal(hostOnly.hosts[0]?.pg?.port, 5432);
  assert.equal(hostOnly.hosts[0]?.timers?.[0]?.maxStaleHours, 12);
  assert.equal(hostOnly.hosts[0]?.backups?.userUnits, true);
  assert.equal(hostOnly.hosts[0]?.security?.envDistDrift?.envMarker, 'M1');
  assert.equal(hostOnly.hosts[0]?.logs?.containers?.[0], 'c1');
  assert.equal(hostOnly.hosts[0]?.logs?.stockUnits?.[0]?.stateFile, '/s.json');
  assert.deepEqual(hostOnly.edge, []);

  // Also accept expectArchiveMode: 'off'
  const pgOff = parseLiveAuditManifest({
    schema: 'siso.live-estate/1',
    estate: 'pg-off',
    hosts: [{ name: 'h', sshTarget: 'h', pg: { dbName: 'd', expectArchiveMode: 'off' } }],
  });
  assert.equal(pgOff.hosts[0]?.pg?.expectArchiveMode, 'off');

  // Exhaustive field-name error assertions for host & nested sections
  const baseHost = { name: 'h', sshTarget: 'h' };
  const hostBadCases: readonly [Record<string, unknown>, RegExp][] = [
    [{ name: '', sshTarget: 'h' }, /hosts\[0\]\.name/],
    [{ name: 'h', sshTarget: 123 }, /hosts\[0\]\.sshTarget/],
    [{ ...baseHost, checkUserUnits: 'yes' }, /hosts\[0\]\.checkUserUnits must be a boolean/],
    [{ ...baseHost, cgroupSlices: 'bad' }, /hosts\[0\]\.cgroupSlices must be an array of strings/],
    [{ ...baseHost, cgroupSlices: [''] }, /hosts\[0\]\.cgroupSlices\[0\]/],
    [{ ...baseHost, maxCgroupRamRatio: Number.NaN }, /hosts\[0\]\.maxCgroupRamRatio must be a finite number/],
    [{ ...baseHost, maxIdleBrowserRamRatio: Number.POSITIVE_INFINITY }, /hosts\[0\]\.maxIdleBrowserRamRatio/],
    [{ ...baseHost, browserProcPattern: '' }, /hosts\[0\]\.browserProcPattern/],
    [{ ...baseHost, diskWarnPct: '65' }, /hosts\[0\]\.diskWarnPct/],
    [{ ...baseHost, diskFailPct: '80' }, /hosts\[0\]\.diskFailPct/],
    [{ ...baseHost, swapFailPct: '80' }, /hosts\[0\]\.swapFailPct/],
    [{ ...baseHost, releaseDirs: 'bad' }, /hosts\[0\]\.releaseDirs must be an array/],
    [{ ...baseHost, releaseDirs: [null] }, /hosts\[0\]\.releaseDirs\[0\] must be an object/],
    [{ ...baseHost, releaseDirs: [{ path: '' }] }, /hosts\[0\]\.releaseDirs\[0\]\.path/],
    [{ ...baseHost, releaseDirs: [{ path: '/r', maxCount: 'bad' }] }, /hosts\[0\]\.releaseDirs\[0\]\.maxCount/],
    [{ ...baseHost, caddyDir: '' }, /hosts\[0\]\.caddyDir/],
    [{ ...baseHost, checkDocker: 1 }, /hosts\[0\]\.checkDocker/],
    [{ ...baseHost, maxExitedContainers: '5' }, /hosts\[0\]\.maxExitedContainers/],
    [{ ...baseHost, timers: 'bad' }, /hosts\[0\]\.timers must be an array/],
    [{ ...baseHost, timers: [null] }, /hosts\[0\]\.timers\[0\] must be an object/],
    [{ ...baseHost, timers: [{ name: '' }] }, /hosts\[0\]\.timers\[0\]\.name/],
    [{ ...baseHost, timers: [{ name: 't', userUnit: 'no' }] }, /hosts\[0\]\.timers\[0\]\.userUnit/],
    [{ ...baseHost, timers: [{ name: 't', maxStaleHours: 'no' }] }, /hosts\[0\]\.timers\[0\]\.maxStaleHours/],
    [{ ...baseHost, pg: 'bad' }, /hosts\[0\]\.pg must be an object/],
    [{ ...baseHost, pg: { dbName: '' } }, /hosts\[0\]\.pg\.dbName/],
    [{ ...baseHost, pg: { dbName: 'd', sudoUser: '' } }, /hosts\[0\]\.pg\.sudoUser/],
    [{ ...baseHost, pg: { dbName: 'd', pgUser: '' } }, /hosts\[0\]\.pg\.pgUser/],
    [{ ...baseHost, pg: { dbName: 'd', port: '5432' } }, /hosts\[0\]\.pg\.port/],
    [{ ...baseHost, pg: { dbName: 'd', expectArchiveMode: 'invalid' } }, /hosts\[0\]\.pg\.expectArchiveMode must be on\|always\|off/],
    [{ ...baseHost, pg: { dbName: 'd', minMaxConnections: 'x' } }, /hosts\[0\]\.pg\.minMaxConnections/],
    [{ ...baseHost, pg: { dbName: 'd', minSharedBuffersMb: 'x' } }, /hosts\[0\]\.pg\.minSharedBuffersMb/],
    [{ ...baseHost, pg: { dbName: 'd', maxIdleConnRatio: 'x' } }, /hosts\[0\]\.pg\.maxIdleConnRatio/],
    [{ ...baseHost, backups: 'bad' }, /hosts\[0\]\.backups must be an object/],
    [{ ...baseHost, backups: { backupUnit: '' } }, /hosts\[0\]\.backups\.backupUnit/],
    [{ ...baseHost, backups: { doctorUnit: '' } }, /hosts\[0\]\.backups\.doctorUnit/],
    [{ ...baseHost, backups: { restoreDrillUnit: '' } }, /hosts\[0\]\.backups\.restoreDrillUnit/],
    [{ ...baseHost, backups: { maxBackupAgeHours: 'x' } }, /hosts\[0\]\.backups\.maxBackupAgeHours/],
    [{ ...baseHost, backups: { maxRestoreDrillDays: 'x' } }, /hosts\[0\]\.backups\.maxRestoreDrillDays/],
    [{ ...baseHost, backups: { requireDeadman: 'x' } }, /hosts\[0\]\.backups\.requireDeadman/],
    [{ ...baseHost, backups: { deadmanLogUnits: 'x' } }, /hosts\[0\]\.backups\.deadmanLogUnits/],
    [{ ...baseHost, backups: { userUnits: 'x' } }, /hosts\[0\]\.backups\.userUnits/],
    [{ ...baseHost, security: 'bad' }, /hosts\[0\]\.security must be an object/],
    [{ ...baseHost, security: { requireUfw: 'x' } }, /hosts\[0\]\.security\.requireUfw/],
    [{ ...baseHost, security: { requireSshLimit: 'x' } }, /hosts\[0\]\.security\.requireSshLimit/],
    [{ ...baseHost, security: { publicPorts: 'x' } }, /hosts\[0\]\.security\.publicPorts must be an array of numbers/],
    [{ ...baseHost, security: { publicPorts: [undefined] } }, /hosts\[0\]\.security\.publicPorts\[0\] must be a number/],
    [{ ...baseHost, security: { publicPorts: ['22'] } }, /hosts\[0\]\.security\.publicPorts\[0\]/],
    [{ ...baseHost, security: { lockFiles: 'x' } }, /hosts\[0\]\.security\.lockFiles/],
    [{ ...baseHost, security: { envDistDrift: 'bad' } }, /hosts\[0\]\.security\.envDistDrift must be an object/],
    [{ ...baseHost, security: { envDistDrift: { envPath: '', distPath: '/d', envMarker: 'a', distMarker: 'b' } } }, /envDistDrift\.envPath/],
    [{ ...baseHost, security: { envDistDrift: { envPath: '/e', distPath: '', envMarker: 'a', distMarker: 'b' } } }, /envDistDrift\.distPath/],
    [{ ...baseHost, security: { envDistDrift: { envPath: '/e', distPath: '/d', envMarker: '', distMarker: 'b' } } }, /envDistDrift\.envMarker/],
    [{ ...baseHost, security: { envDistDrift: { envPath: '/e', distPath: '/d', envMarker: 'a', distMarker: '' } } }, /envDistDrift\.distMarker/],
    [{ ...baseHost, logs: 'bad' }, /hosts\[0\]\.logs must be an object/],
    [{ ...baseHost, logs: { units: 'x' } }, /hosts\[0\]\.logs\.units/],
    [{ ...baseHost, logs: { userUnits: 'x' } }, /hosts\[0\]\.logs\.userUnits/],
    [{ ...baseHost, logs: { containers: 'x' } }, /hosts\[0\]\.logs\.containers/],
    [{ ...baseHost, logs: { noiseThreshold24h: 'x' } }, /hosts\[0\]\.logs\.noiseThreshold24h/],
    [{ ...baseHost, logs: { probeConfigPaths: 'x' } }, /hosts\[0\]\.logs\.probeConfigPaths/],
    [{ ...baseHost, logs: { deadUpstreamUnits: 'x' } }, /hosts\[0\]\.logs\.deadUpstreamUnits/],
    [{ ...baseHost, logs: { stockUnits: 'x' } }, /hosts\[0\]\.logs\.stockUnits must be an array/],
    [{ ...baseHost, logs: { stockUnits: [null] } }, /hosts\[0\]\.logs\.stockUnits\[0\] must be an object/],
    [{ ...baseHost, logs: { stockUnits: [{ unit: 'u', failPatterns: [] }] } }, /failPatterns must be non-empty/],
    [{ ...baseHost, logs: { stockUnits: [{ unit: '', failPatterns: ['a'] }] } }, /stockUnits\[0\]\.unit/],
    [{ ...baseHost, logs: { stockUnits: [{ unit: 'u', userUnit: 'x', failPatterns: ['a'] }] } }, /stockUnits\[0\]\.userUnit/],
    [{ ...baseHost, logs: { stockUnits: [{ unit: 'u', stateFile: '', failPatterns: ['a'] }] } }, /stockUnits\[0\]\.stateFile/],
    [{ ...baseHost, logs: { stockUnits: [{ unit: 'u', label: '', failPatterns: ['a'] }] } }, /stockUnits\[0\]\.label/],
  ];
  for (const [host, pattern] of hostBadCases) {
    assert.throws(
      () => parseLiveAuditManifest({ schema: 'siso.live-estate/1', estate: 'e', hosts: [host] }),
      pattern,
    );
  }

  // Exhaustive field-name error assertions for edge targets
  const baseEdge = { hostname: 'a.example.com' };
  const edgeBadCases: readonly [Record<string, unknown>, RegExp][] = [
    [{ hostname: '' }, /edge\[0\]\.hostname/],
    [{ ...baseEdge, path: '' }, /edge\[0\]\.path/],
    [{ ...baseEdge, expectedStatus: '200' }, /edge\[0\]\.expectedStatus/],
    [{ ...baseEdge, expectedRedirectIncludes: '' }, /edge\[0\]\.expectedRedirectIncludes/],
    [{ ...baseEdge, requireHsts: 'x' }, /edge\[0\]\.requireHsts/],
    [{ ...baseEdge, requireHstsIncludeSubDomains: 'x' }, /edge\[0\]\.requireHstsIncludeSubDomains/],
    [{ ...baseEdge, requireNosniff: 'x' }, /edge\[0\]\.requireNosniff/],
    [{ ...baseEdge, requireReferrerPolicy: 'x' }, /edge\[0\]\.requireReferrerPolicy/],
    [{ ...baseEdge, requireCsp: 'x' }, /edge\[0\]\.requireCsp/],
    [{ ...baseEdge, requireFrameOptions: 'x' }, /edge\[0\]\.requireFrameOptions/],
    [{ ...baseEdge, certWarnDays: '30' }, /edge\[0\]\.certWarnDays/],
    [{ ...baseEdge, certFailDays: '14' }, /edge\[0\]\.certFailDays/],
    [{ ...baseEdge, tlsOnly: 'x' }, /edge\[0\]\.tlsOnly/],
  ];
  for (const [edge, pattern] of edgeBadCases) {
    assert.throws(
      () => parseLiveAuditManifest({ schema: 'siso.live-estate/1', estate: 'e', edge: [edge] }),
      pattern,
    );
  }
});

test('resolveSshTarget resolves plain aliases and env: variables fail-closed', () => {
  assert.equal(resolveSshTarget('core-eu-vps', {}), 'core-eu-vps');
  assert.equal(resolveSshTarget('env:MY_BOX_SSH', { MY_BOX_SSH: '  ops-alias  ' }), 'ops-alias');
  assert.equal(resolveSshTarget('env: MY_BOX_SSH ', { MY_BOX_SSH: 'ops-alias' }), 'ops-alias');
  assert.throws(() => resolveSshTarget('env:MY_BOX_SSH', {}), /unset/);
  assert.throws(() => resolveSshTarget('env:MY_BOX_SSH', { MY_BOX_SSH: '   ' }), /unset/);
  assert.throws(() => resolveSshTarget('env:bad-name', {}), /invalid env sshTarget/);
  assert.throws(() => resolveSshTarget('env:1BAD', {}), /invalid env sshTarget/);
  assert.throws(() => resolveSshTarget('env:AUDIT_LIVE_UNSET_DEFAULT_ENV_TEST'), /unset/);
});

test('redactAuditText, redactHostSnapshot, and redactEdgeSnapshot scrub secrets, IPs, tokens, and headers', () => {
  const sampleCred = ['Bear', 'er ', 'dummy_redacted_val_123456'].join('');
  const sampleBasic = ['Bas', 'ic ', 'dXNlcjpwYXNzMTIzNA=='].join('');
  const sampleKey = ['api', '_key=', 'sample_val_987654'].join('');
  const samplePem = ['-----BEGIN ', 'CUSTOM PRIVATE KEY-----\nbody123\n-----END CUSTOM PRIVATE KEY-----'].join('');
  const sampleAws = ['AK', 'IA', '0123456789ABCDEF'].join('');
  const longTok = 'A'.repeat(40);
  const shortTok = 'B'.repeat(39);

  assert.equal(redactAuditText(sampleAws), '[secret]');
  assert.equal(redactAuditText(samplePem), '[secret]');

  const dirty = [
    sampleCred,
    sampleBasic,
    sampleKey,
    samplePem,
    sampleAws,
    'https://alice:hunter2@db.example.com/path',
    'from 203.0.113.42 and 2001:0db8:85a3:0000:0000:8a2e:0370:7334 and 2001:db8::42',
    'user ops@corp.test',
    'on 127.0.0.1 and 0.0.0.0 and ::1 and ::',
    longTok,
    shortTok,
    'ctrl\t\n\x00end',
  ].join(' ');
  const clean = redactAuditText(dirty);
  assert.doesNotMatch(clean, /dummy_redacted_val/);
  assert.doesNotMatch(clean, /dXNlcjpwYXNzMTIzNA/);
  assert.doesNotMatch(clean, /sample_val_987654/);
  assert.doesNotMatch(clean, /PRIVATE KEY/);
  assert.doesNotMatch(clean, /body123/);
  assert.doesNotMatch(clean, /0123456789ABCDEF/);
  assert.doesNotMatch(clean, /hunter2/);
  assert.doesNotMatch(clean, /203\.0\.113\.42/);
  assert.doesNotMatch(clean, /2001:0db8/);
  assert.doesNotMatch(clean, /2001:db8::42/);
  assert.doesNotMatch(clean, /ops@corp\.test/);
  assert.doesNotMatch(clean, new RegExp(longTok));
  assert.match(clean, /https:\/\/\[redacted\]@db\.example\.com\/path/);
  assert.match(clean, /127\.0\.0\.1/);
  assert.match(clean, /0\.0\.0\.0/);
  assert.match(clean, /::1/);
  assert.match(clean, /\[ip\]/);
  assert.match(clean, /\[email\]/);
  assert.match(clean, /\[secret\]/);
  assert.match(clean, /\[token\]/);
  assert.match(clean, new RegExp(shortTok));
  assert.match(clean, /ctrl end/);

  // Exact length bounds: 320 stays intact, 321 truncates to 320 with ellipsis; >4096 trims tail word
  const exact320 = 'x '.repeat(160).trim();
  assert.equal(exact320.length, 319);
  const exact320b = `${exact320}y`;
  assert.equal(exact320b.length, 320);
  assert.equal(redactAuditText(exact320b), exact320b);
  const over320 = `${exact320b}z`;
  const trunc = redactAuditText(over320);
  assert.equal(trunc.length, 320);
  assert.ok(trunc.endsWith('…'));

  const exact4096 = `${'a '.repeat(2045)}tail45`;
  assert.equal(exact4096.length, 4096);
  assert.ok(redactAuditText(exact4096).length === 320);
  const over4096 = `${' '.repeat(4090)}partialsecretword`;
  assert.equal(redactAuditText(over4096), '');

  // redactHostSnapshot: defined and undefined branches
  const dirtyHost: HostProbeSnapshot = {
    ...healthyHostSnap('box'),
    error: 'err from 203.0.113.1',
    failedSystemUnits: ['u-203.0.113.2.service'],
    failedUserUnits: ['uu-203.0.113.3.service'],
    pg: {
      ok: false,
      error: 'pg 203.0.113.4',
      archiveMode: null,
      walLevel: null,
      maxConnections: null,
      sharedBuffersMb: null,
      activeConnections: null,
      idleConnections: null,
      archiverFailedCount: null,
    },
    security: {
      ufwActive: true,
      sshRateLimited: true,
      sshPasswordAuth: false,
      sshPermitRootLogin: 'no',
      listeners: [
        { address: '203.0.113.5', port: 8080, process: 'proc ops@corp.test' },
        { address: '[2001:db8::9]', port: 8081, process: 'v6' },
        { address: '127.0.0.1', port: 5432, process: 'pg' },
        { address: '::1', port: 5433, process: 'pg6' },
        { address: '::', port: 443, process: 'caddy' },
      ],
      lockFiles: {},
      envDistDrift: false,
    },
    logs: {
      topRepeatedLines24h: [{ source: 's-203.0.113.6', count: 55, sample: 'ops@corp.test' }],
      intentional401Configs: ['/cfg/203.0.113.7.json'],
      deadUpstreamHits: [{ source: 'd-203.0.113.8', count: 7, sample: '203.0.113.9' }],
      stockHits: [{ unit: 'u-203.0.113.10', label: 'l ops@corp.test', matchedPattern: 'p-203.0.113.11', sample: 's-203.0.113.12' }],
    },
  };
  const cleanHost = redactHostSnapshot(dirtyHost);
  assert.equal(cleanHost.error, 'err from [ip]');
  assert.deepEqual(cleanHost.failedSystemUnits, ['u-[ip].service']);
  assert.deepEqual(cleanHost.failedUserUnits, ['uu-[ip].service']);
  assert.equal(cleanHost.pg?.error, 'pg [ip]');
  assert.deepEqual(cleanHost.security?.listeners, [
    { address: '[ip]', port: 8080, process: 'proc [email]' },
    { address: '[[ip]]', port: 8081, process: 'v6' },
    { address: '127.0.0.1', port: 5432, process: 'pg' },
    { address: '::1', port: 5433, process: 'pg6' },
    { address: '::', port: 443, process: 'caddy' },
  ]);
  assert.deepEqual(cleanHost.logs?.topRepeatedLines24h, [{ source: 's-[ip]', count: 55, sample: '[email]' }]);
  assert.deepEqual(cleanHost.logs?.intentional401Configs, ['/cfg/[ip].json']);
  assert.deepEqual(cleanHost.logs?.deadUpstreamHits, [{ source: 'd-[ip]', count: 7, sample: '[ip]' }]);
  assert.deepEqual(cleanHost.logs?.stockHits, [
    { unit: 'u-[ip]', label: 'l [email]', matchedPattern: 'p-[ip]', sample: 's-[ip]' },
  ]);

  const minimalHost = redactHostSnapshot({ ...healthyHostSnap('min'), error: undefined, pg: undefined, security: undefined, logs: undefined });
  assert.equal(minimalHost.error, undefined);
  assert.equal(minimalHost.pg, undefined);
  assert.equal(minimalHost.security, undefined);
  assert.equal(minimalHost.logs, undefined);

  // redactEdgeSnapshot: strips cookie/set-cookie/authorization headers, redacts errors/issuer/location
  const cleanEdge = redactEdgeSnapshot({
    ...healthyEdgeSnap('app.example.com'),
    dnsError: 'dns 203.0.113.1',
    tlsError: 'tls 203.0.113.2',
    httpError: 'http 203.0.113.3',
    certIssuer: 'issuer ops@corp.test',
    location: 'https://u:p@app.example.com/go',
    headers: {
      'Set-Cookie': 'sid=1',
      Authorization: 'Bearer abcdefgh1234',
      Cookie: 'a=b',
      'X-Custom': 'val 203.0.113.4',
    },
  });
  assert.equal(cleanEdge.dnsError, 'dns [ip]');
  assert.equal(cleanEdge.tlsError, 'tls [ip]');
  assert.equal(cleanEdge.httpError, 'http [ip]');
  assert.equal(cleanEdge.certIssuer, 'issuer [email]');
  assert.equal(cleanEdge.location, 'https://[redacted]@app.example.com/go');
  assert.deepEqual(cleanEdge.headers, { 'x-custom': 'val [ip]' });

  const nullEdge = redactEdgeSnapshot({
    ...healthyEdgeSnap('null.example.com'),
    certIssuer: null,
    location: null,
    headers: {},
  });
  assert.equal(nullEdge.certIssuer, null);
  assert.equal(nullEdge.location, null);
  assert.equal(nullEdge.dnsError, undefined);
  assert.equal(nullEdge.tlsError, undefined);
  assert.equal(nullEdge.httpError, undefined);
});

test('evaluateLiveAudit passes GREEN when all 6 layers are healthy and formats clean table', () => {
  const receipt = evaluateLiveAudit(
    SAMPLE_LIVE_ESTATE_MANIFEST,
    [healthyHostSnap('edge-us-box'), healthyHostSnap('core-eu-vps')],
    [healthyEdgeSnap('app.example.com'), healthyEdgeSnap('portal.example.com')],
    NOW,
  );
  assert.equal(receipt.schema, LIVE_AUDIT_SCHEMA);
  assert.equal(receipt.status, 'GREEN');
  assert.equal(receipt.summary.hostsChecked, 2);
  assert.equal(receipt.summary.edgeChecked, 2);
  assert.equal(receipt.summary.failCount, 0);
  assert.equal(receipt.summary.warnCount, 0);
  assert.equal(exitCodeForReceipt(receipt, true), 0);
  assert.match(receipt.digestSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(receipt.hosts[0]?.metrics, {
    diskUsedPct: 40,
    swapUsedPct: 1,
    oomKills7d: 0,
    oomKills14d: 0,
    failedSystemUnits: 0,
    failedUserUnits: 0,
    exitedContainers: 0,
    pgArchiveMode: 'on',
  });
  assert.deepEqual(receipt.hosts[0]?.layers.map((l) => [l.layer, l.name, l.status, l.failCount, l.warnCount]), [
    [1, 'Host / Cgroup / OOM', 'GREEN', 0, 0],
    [2, 'Units / Timers / Retention', 'GREEN', 0, 0],
    [3, 'Effective Runtime Durability', 'GREEN', 0, 0],
    [4, 'Security & Walls', 'GREEN', 0, 0],
    [6, 'Log Anomaly & Noise', 'GREEN', 0, 0],
  ]);
  const table = formatLiveAuditTable(receipt);
  assert.match(table, /AUDIT OS \[GREEN\]/);
  assert.match(table, /FINDINGS: none \(all 6 layers GREEN\)/);
  assert.match(table, /HOSTS:\n  Host\s+Status\s+Disk\s+OOM7d\s+FailedU\s+Exited\s+PG-PITR\s+Elapsed/);
  assert.match(table, /EDGE:\n  Hostname\s+Status\s+HTTP\s+CertDays\s+Latency/);
  assert.match(table, /app\.example\.com\s+GREEN\s+200\s+65d\s+140ms/);
});

test('evaluateLiveAudit enforces exact boundaries across Layers 1, 2, 3, 4, 5, and 6', () => {
  // Layer 1 boundaries with omitted thresholds (exercises defaults: 80, 65, 80, 0.85, 0.25)
  const minManifest: LiveAuditManifest = {
    schema: 'siso.live-estate/1',
    estate: 'bounds',
    hosts: [{
      name: 'b1',
      sshTarget: 'b1',
      releaseDirs: [{ path: '/rel' }],
      timers: [
        { name: 'missing.timer', maxStaleHours: 6 },
        { name: 'failed-res.timer', maxStaleHours: 6 },
        { name: 'failed-act.timer', maxStaleHours: 6 },
        { name: 'stale.timer', maxStaleHours: 6 },
        { name: 'fresh.timer', maxStaleHours: 6 },
      ],
      pg: {
        dbName: 'db',
        expectArchiveMode: 'on',
        minMaxConnections: 200,
        minSharedBuffersMb: 512,
      },
      backups: {
        backupUnit: 'bk.service',
        restoreDrillUnit: 'dr.service',
        requireDeadman: true,
      },
      security: {
        requireSshLimit: true,
        lockFiles: ['/lock-miss', '/lock-ok'],
      },
      logs: {},
    }],
    edge: [],
  };

  // Exactly at non-failing boundaries -> GREEN
  const atBoundary = evaluateLiveAudit(
    minManifest,
    [{
      ...healthyHostSnap('b1'),
      diskUsedPct: 64,
      swapUsedPct: 79,
      oomKills7d: 0,
      oomKills14d: 0,
      zombieCount: 0,
      hostRamBytes: 100 * GIB,
      idleBrowserRssBytes: 25 * GIB,
      slices: [
        { name: 'ok.slice', memoryCurrentBytes: 10 * GIB, memoryHighBytes: 80 * GIB, memoryMaxBytes: 85 * GIB },
        { name: 'null.slice', memoryCurrentBytes: 10 * GIB, memoryHighBytes: null, memoryMaxBytes: null },
      ],
      timers: [
        { name: 'missing.timer', activeState: 'active', result: 'success', ageHours: 6 },
        { name: 'failed-res.timer', activeState: 'active', result: 'success', ageHours: null },
        { name: 'failed-act.timer', activeState: 'active', result: 'success', ageHours: 1 },
        { name: 'stale.timer', activeState: 'active', result: 'success', ageHours: 6 },
        { name: 'fresh.timer', activeState: 'active', result: 'success', ageHours: 1 },
      ],
      releaseDirCounts: { '/rel': 10 },
      exitedContainers: 5,
      staleCaddyBackupCount: 0,
      pg: {
        ok: true,
        archiveMode: 'on',
        walLevel: 'replica',
        maxConnections: 200,
        sharedBuffersMb: 512,
        activeConnections: 10,
        idleConnections: 50,
        archiverFailedCount: 0,
      },
      backups: {
        backupAgeHours: 36,
        backupResult: 'success',
        doctorResult: 'success',
        restoreDrillAgeDays: 14,
        restoreDrillResult: 'success',
        deadmanStatus: 'configured',
      },
      security: {
        ufwActive: true,
        sshRateLimited: true,
        sshPasswordAuth: false,
        sshPermitRootLogin: 'prohibit-password',
        listeners: [
          { address: '0.0.0.0', port: 22, process: 'sshd' },
          { address: '*', port: 80, process: 'caddy' },
          { address: '::', port: 443, process: 'caddy' },
          { address: '127.0.0.1', port: 9999, process: 'internal' },
        ],
        lockFiles: { '/lock-miss': true, '/lock-ok': true },
        envDistDrift: false,
      },
      logs: {
        topRepeatedLines24h: [{ source: 'u', count: 500, sample: 'at cap' }],
        intentional401Configs: [],
        deadUpstreamHits: [],
        stockHits: [],
      },
    }],
    [],
    NOW,
  );
  assert.equal(atBoundary.status, 'GREEN', `expected GREEN, got ${JSON.stringify(atBoundary.findings)}`);

  // Step 1 past boundaries (warn/fail variants)
  const tripped = evaluateLiveAudit(
    minManifest,
    [{
      ...healthyHostSnap('b1'),
      diskUsedPct: 65,
      swapUsedPct: 80,
      oomKills7d: 0,
      oomKills14d: 2,
      zombieCount: 3,
      hostRamBytes: 100 * GIB,
      idleBrowserProcCount: 12,
      idleBrowserRssBytes: 26 * GIB,
      slices: [
        { name: 'warn95.slice', memoryCurrentBytes: 10 * GIB, memoryHighBytes: 80 * GIB, memoryMaxBytes: 95 * GIB },
        { name: 'fail96.slice', memoryCurrentBytes: 10 * GIB, memoryHighBytes: 80 * GIB, memoryMaxBytes: 96 * GIB },
      ],
      failedSystemUnits: ['broken.service'],
      timers: [
        { name: 'failed-res.timer', activeState: 'inactive', result: 'failed', ageHours: 1 },
        { name: 'failed-act.timer', activeState: 'failed', result: 'timeout', ageHours: 1 },
        { name: 'stale.timer', activeState: 'active', result: 'success', ageHours: 6.5 },
        { name: 'fresh.timer', activeState: 'active', result: 'success', ageHours: 1 },
      ],
      releaseDirCounts: { '/rel': 11 },
      exitedContainers: 6,
      staleCaddyBackupCount: 2,
      pg: {
        ok: true,
        archiveMode: 'on',
        walLevel: 'replica',
        maxConnections: 199,
        sharedBuffersMb: 511,
        activeConnections: 10,
        idleConnections: 50,
        archiverFailedCount: 2,
      },
      backups: {
        backupAgeHours: 36.5,
        backupResult: 'success',
        doctorResult: 'success',
        restoreDrillAgeDays: 14.5,
        restoreDrillResult: 'success',
        deadmanStatus: 'not_configured',
      },
      security: {
        ufwActive: false,
        sshRateLimited: false,
        sshPasswordAuth: true,
        sshPermitRootLogin: 'yes',
        listeners: [
          { address: '[::]', port: 9001, process: '' },
          { address: ':::', port: 9002, process: 'p2' },
          { address: '*', port: 9003, process: 'p3' },
        ],
        lockFiles: { '/lock-miss': false, '/lock-ok': true },
        envDistDrift: true,
      },
      logs: {
        topRepeatedLines24h: [{ source: 'u', count: 501, sample: 'over cap' }],
        intentional401Configs: [],
        deadUpstreamHits: [],
        stockHits: [],
      },
    }],
    [],
    NOW,
  );
  const byCode = new Map(tripped.findings.map((f) => [f.code, f]));
  assert.equal(byCode.get('DISK_HIGH')?.severity, 'warn');
  assert.match(byCode.get('DISK_HIGH')?.detail ?? '', /65% >= 65%/);
  assert.equal(byCode.get('SWAP_CRITICAL')?.severity, 'fail');
  assert.match(byCode.get('SWAP_CRITICAL')?.detail ?? '', /80% >= 80%/);
  assert.equal(byCode.get('OOM_KILLS_14D')?.severity, 'warn');
  assert.match(byCode.get('OOM_KILLS_14D')?.detail ?? '', /2 kernel/);
  assert.equal(byCode.get('CGROUP_OVERCOMMIT:warn95.slice')?.severity, 'warn');
  assert.match(byCode.get('CGROUP_OVERCOMMIT:warn95.slice')?.detail ?? '', /95% of HostRAM \(> 85%/);
  assert.equal(byCode.get('CGROUP_OVERCOMMIT:fail96.slice')?.severity, 'fail');
  assert.match(byCode.get('CGROUP_OVERCOMMIT:fail96.slice')?.detail ?? '', /96% of HostRAM/);
  assert.equal(byCode.get('IDLE_BROWSER_RSS_HIGH')?.severity, 'warn');
  assert.match(byCode.get('IDLE_BROWSER_RSS_HIGH')?.detail ?? '', /12 browser.*26\.00 GiB \(26% of HostRAM > 25%\)/);
  assert.equal(byCode.get('ZOMBIE_PROCS')?.severity, 'warn');
  assert.match(byCode.get('ZOMBIE_PROCS')?.detail ?? '', /3 zombie/);
  assert.equal(byCode.get('FAILED_SYSTEM_UNIT:broken.service')?.severity, 'fail');
  assert.equal(byCode.get('TIMER_MISSING:missing.timer')?.severity, 'warn');
  assert.equal(byCode.get('TIMER_FAILED:failed-res.timer')?.severity, 'fail');
  assert.equal(byCode.get('TIMER_FAILED:failed-act.timer')?.severity, 'fail');
  assert.equal(byCode.get('TIMER_STALE:stale.timer')?.severity, 'fail');
  assert.match(byCode.get('TIMER_STALE:stale.timer')?.detail ?? '', /6\.5h ago \(> 6h/);
  assert.equal(byCode.get('RELEASE_DIR_BLOAT:/rel')?.severity, 'warn');
  assert.equal(byCode.get('EXITED_CONTAINERS_HIGH')?.severity, 'warn');
  assert.equal(byCode.get('STALE_CADDYFILE_BAK')?.severity, 'warn');
  assert.match(byCode.get('STALE_CADDYFILE_BAK')?.detail ?? '', /\/etc\/caddy/);
  assert.equal(byCode.get('PG_MAX_CONN_LOW')?.severity, 'warn');
  assert.equal(byCode.get('PG_SHARED_BUFFERS_LOW')?.severity, 'warn');
  assert.equal(byCode.get('PG_ARCHIVER_FAILED')?.severity, 'fail');
  assert.equal(byCode.get('PG_CONN_PRESSURE')?.severity, 'warn');
  assert.match(byCode.get('PG_CONN_PRESSURE')?.detail ?? '', /60\/199 \(30% > 30%/);
  assert.equal(byCode.get('BACKUP_STALE_OR_FAILED')?.severity, 'fail');
  assert.match(byCode.get('BACKUP_STALE_OR_FAILED')?.detail ?? '', /36\.5h/);
  assert.equal(byCode.get('RESTORE_DRILL_STALE_OR_FAILED')?.severity, 'fail');
  assert.match(byCode.get('RESTORE_DRILL_STALE_OR_FAILED')?.detail ?? '', /14\.5d/);
  assert.equal(byCode.get('BACKUP_DEADMAN_UNCONFIGURED')?.severity, 'fail');
  assert.equal(byCode.get('UFW_INACTIVE')?.severity, 'fail');
  assert.equal(byCode.get('SSH_PASSWORD_AUTH')?.severity, 'fail');
  assert.equal(byCode.get('SSH_ROOT_PASSWORD')?.severity, 'fail');
  assert.equal(byCode.get('SSH_NO_UFW_LIMIT')?.severity, 'warn');
  assert.equal(byCode.get('WILDCARD_SOCKET_BIND')?.severity, 'warn');
  assert.match(byCode.get('WILDCARD_SOCKET_BIND')?.detail ?? '', /3 non-public.*proc\(\[::\]:9001\)/);
  assert.equal(byCode.get('LOCK_FILE_MISSING:/lock-miss')?.severity, 'warn');
  assert.equal(byCode.get('ENV_DIST_DRIFT')?.severity, 'fail');
  assert.equal(byCode.get('LOG_NOISE_FLOOD:u')?.severity, 'warn');
  assert.equal(byCode.has('TIMER_FAILED:fresh.timer'), false);
  const layer6 = tripped.hosts[0]?.layers.find((l) => l.layer === 6);
  assert.deepEqual(layer6, { layer: 6, name: 'Log Anomaly & Noise', status: 'AMBER', failCount: 0, warnCount: 1 });
  assert.equal(tripped.hosts[0]?.metrics.diskUsedPct, 65);
  assert.equal(tripped.hosts[0]?.metrics.swapUsedPct, 80);

  // Additional branch checks: diskCritical (>=80), hostRamBytes=0 skip, missing pg/backups, failed backup/drill, requireUfw=false
  const firstHost = minManifest.hosts[0];
  assert.ok(firstHost !== undefined);
  const altHost = evaluateLiveAudit(
    {
      ...minManifest,
      hosts: [{
        ...firstHost,
        security: { requireUfw: false },
      }],
    },
    [{
      ...healthyHostSnap('b1'),
      diskUsedPct: 80,
      hostRamBytes: 0,
      idleBrowserRssBytes: 99 * GIB,
      slices: [{ name: 's', memoryCurrentBytes: 0, memoryHighBytes: null, memoryMaxBytes: 99 * GIB }],
      pg: undefined,
      backups: undefined,
      security: {
        ufwActive: false,
        sshRateLimited: null,
        sshPasswordAuth: false,
        sshPermitRootLogin: 'no',
        listeners: [],
        lockFiles: {},
        envDistDrift: null,
      },
      logs: undefined,
    }],
    [],
    NOW,
  );
  const altCodes = new Map(altHost.findings.map((f) => [f.code, f]));
  assert.equal(altCodes.get('DISK_CRITICAL')?.severity, 'fail');
  assert.equal(altCodes.has('DISK_HIGH'), false);
  assert.equal(altCodes.has('CGROUP_OVERCOMMIT:s'), false);
  assert.equal(altCodes.has('IDLE_BROWSER_RSS_HIGH'), false);
  assert.equal(altCodes.get('PG_PROBE_FAILED')?.detail, 'PG runtime probe failed: no response');
  assert.equal(altCodes.get('BACKUP_AGE_UNKNOWN')?.severity, 'fail');
  assert.equal(altCodes.get('RESTORE_DRILL_MISSING')?.severity, 'warn');
  assert.equal(altCodes.get('BACKUP_DEADMAN_UNCONFIGURED')?.severity, 'fail');
  assert.equal(altCodes.has('UFW_INACTIVE'), false);

  // Backup/drill failed results with fresh age + pg.ok=false with explicit error
  const failedDurability = evaluateLiveAudit(
    minManifest,
    [{
      ...healthyHostSnap('b1'),
      pg: {
        ok: false,
        error: 'psql denied',
        archiveMode: null,
        walLevel: null,
        maxConnections: null,
        sharedBuffersMb: null,
        activeConnections: null,
        idleConnections: null,
        archiverFailedCount: null,
      },
      backups: {
        backupAgeHours: 1,
        backupResult: 'failed',
        doctorResult: 'success',
        restoreDrillAgeDays: 1,
        restoreDrillResult: 'failed',
        deadmanStatus: 'unknown',
      },
    }],
    [],
    NOW,
  );
  const fdCodes = new Map(failedDurability.findings.map((f) => [f.code, f]));
  assert.match(fdCodes.get('PG_PROBE_FAILED')?.detail ?? '', /psql denied/);
  assert.equal(fdCodes.get('BACKUP_STALE_OR_FAILED')?.severity, 'fail');
  assert.equal(fdCodes.get('RESTORE_DRILL_STALE_OR_FAILED')?.severity, 'fail');
  assert.equal(fdCodes.has('BACKUP_DEADMAN_UNCONFIGURED'), false);
});

test('evaluateLiveAudit covers all Layer 5 edge boundaries, missing snapshots, tlsOnly, redirects, and headers', () => {
  const edgeManifest: LiveAuditManifest = {
    schema: 'siso.live-estate/1',
    estate: 'edge-bounds',
    hosts: [],
    edge: [
      { hostname: 'missing.example.com' },
      { hostname: 'tls-only.example.com', tlsOnly: true },
      {
        hostname: 'strict.example.com',
        path: '/go',
        expectedStatus: 302,
        expectedRedirectIncludes: '/login',
        requireHstsIncludeSubDomains: true,
        requireCsp: true,
        requireFrameOptions: true,
      },
      {
        hostname: 'relaxed.example.com',
        requireHsts: false,
        requireNosniff: false,
        requireReferrerPolicy: false,
      },
      {
        hostname: 'warn-only.example.com',
        requireCsp: true,
      },
      { hostname: 'five.example.com' },
    ],
  };

  const receipt = evaluateLiveAudit(
    edgeManifest,
    [],
    [
      { ...healthyEdgeSnap('tls-only.example.com'), certDaysRemaining: 13, httpStatus: null, latencyMs: null },
      {
        ...healthyEdgeSnap('strict.example.com', '/go'),
        certDaysRemaining: 14,
        httpStatus: 200,
        location: 'https://strict.example.com/other',
        headers: {
          'strict-transport-security': 'max-age=3600',
          'x-content-type-options': 'wrong',
          'referrer-policy': '',
        },
      },
      {
        ...healthyEdgeSnap('relaxed.example.com'),
        certDaysRemaining: 30,
        httpStatus: 499,
        headers: {},
      },
      {
        ...healthyEdgeSnap('warn-only.example.com'),
        certDaysRemaining: 60,
        httpStatus: 200,
        headers: {
          'strict-transport-security': 'max-age=3600',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
        },
      },
      {
        ...healthyEdgeSnap('five.example.com'),
        certDaysRemaining: 29,
        httpStatus: 500,
        headers: {
          'strict-transport-security': 'max-age=3600',
          'x-content-type-options': 'NOSNIFF',
          'referrer-policy': 'no-referrer',
        },
      },
    ],
    NOW,
  );

  const fFor = (host: string) => new Map(receipt.findings.filter((f) => f.target === host).map((f) => [f.code, f]));
  const eFor = (host: string) => receipt.edge.find((e) => e.hostname === host);

  const miss = fFor('missing.example.com');
  assert.equal(eFor('missing.example.com')?.status, 'RED');
  assert.match(miss.get('DNS_UNRESOLVED')?.detail ?? '', /missing edge snapshot/);
  assert.equal(miss.get('TLS_PROBE_FAILED')?.severity, 'fail');
  assert.equal(miss.get('HTTP_UNREACHABLE')?.severity, 'fail');

  const tlsOnly = fFor('tls-only.example.com');
  assert.equal(tlsOnly.get('CERT_EXPIRY_CRITICAL')?.severity, 'fail');
  assert.match(tlsOnly.get('CERT_EXPIRY_CRITICAL')?.detail ?? '', /13d \(< 14d/);
  assert.equal(tlsOnly.has('HTTP_UNREACHABLE'), false);

  const strict = fFor('strict.example.com');
  assert.equal(strict.get('CERT_EXPIRY_SOON')?.severity, 'warn');
  assert.equal(strict.get('HTTP_STATUS_MISMATCH')?.severity, 'fail');
  assert.equal(strict.get('REDIRECT_MISMATCH')?.severity, 'fail');
  assert.equal(strict.get('HSTS_NO_SUBDOMAINS')?.severity, 'warn');
  assert.match(strict.get('MISSING_SECURITY_HEADERS')?.detail ?? '', /nosniff, Referrer-Policy, CSP, X-Frame-Options/);

  assert.equal(eFor('relaxed.example.com')?.status, 'GREEN');
  assert.equal(fFor('relaxed.example.com').size, 0);
  assert.equal(eFor('warn-only.example.com')?.status, 'AMBER');

  const five = fFor('five.example.com');
  assert.equal(five.get('HTTP_5XX')?.severity, 'fail');
  assert.equal(five.get('CERT_EXPIRY_SOON')?.severity, 'warn');
  assert.equal(five.has('MISSING_SECURITY_HEADERS'), false);

  // Formatting when hosts is empty & edge has both null and non-null metrics
  const table = formatLiveAuditTable(receipt);
  assert.doesNotMatch(table, /HOSTS:/);
  assert.match(table, /EDGE:/);
  assert.match(table, /missing\.example\.com\s+RED\s+-\s+-\s+-/);
  assert.match(table, /relaxed\.example\.com\s+GREEN\s+499\s+30d\s+140ms/);
});

test('evaluateLiveAudit catches all 6 real production failure classes and supports --diff escalations/resolutions', () => {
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
  assert.equal(diff.schema, 'siso.live-audit-diff/1');
  assert.equal(diff.previousStatus, 'GREEN');
  assert.equal(diff.currentStatus, 'RED');
  assert.ok(diff.newFailures.length >= 4);
  assert.ok(diff.newWarnings.length >= 8);
  assert.equal(diff.resolvedFailures.length, 0);
  assert.equal(diff.resolvedWarnings.length, 0);
  assert.equal(diff.unchangedCount, 0);

  // Reverse diff + same-ID severity escalation/de-escalation + unchanged finding
  const reverse = diffLiveAuditReceipts(curr, baseline);
  assert.equal(reverse.resolvedFailures.length, diff.newFailures.length);
  assert.equal(reverse.resolvedWarnings.length, diff.newWarnings.length);

  const prevEsc = evaluateLiveAudit(
    {
      schema: 'siso.live-estate/1',
      estate: 'esc',
      hosts: [{ name: 'h', sshTarget: 'h' }],
      edge: [],
    },
    [{
      ...healthyHostSnap('h'),
      hostRamBytes: 100 * GIB,
      zombieCount: 1,
      slices: [
        { name: 'esc.slice', memoryCurrentBytes: 0, memoryHighBytes: null, memoryMaxBytes: 90 * GIB },
        { name: 'deesc.slice', memoryCurrentBytes: 0, memoryHighBytes: null, memoryMaxBytes: 98 * GIB },
      ],
    }],
    [],
    NOW - 1000,
  );
  const currEsc = evaluateLiveAudit(
    {
      schema: 'siso.live-estate/1',
      estate: 'esc',
      hosts: [{ name: 'h', sshTarget: 'h' }],
      edge: [],
    },
    [{
      ...healthyHostSnap('h'),
      hostRamBytes: 100 * GIB,
      zombieCount: 1,
      slices: [
        { name: 'esc.slice', memoryCurrentBytes: 0, memoryHighBytes: null, memoryMaxBytes: 98 * GIB },
        { name: 'deesc.slice', memoryCurrentBytes: 0, memoryHighBytes: null, memoryMaxBytes: 90 * GIB },
      ],
    }],
    [],
    NOW,
  );
  const escDiff = diffLiveAuditReceipts(prevEsc, currEsc);
  assert.equal(escDiff.unchangedCount, 1);
  assert.deepEqual(escDiff.newFailures.map((f) => f.code), ['CGROUP_OVERCOMMIT:esc.slice']);
  assert.deepEqual(escDiff.resolvedWarnings.map((f) => f.code), ['CGROUP_OVERCOMMIT:esc.slice']);
  assert.deepEqual(escDiff.newWarnings.map((f) => f.code), ['CGROUP_OVERCOMMIT:deesc.slice']);
  assert.deepEqual(escDiff.resolvedFailures.map((f) => f.code), ['CGROUP_OVERCOMMIT:deesc.slice']);

  const table = formatLiveAuditTable(curr, diff);
  assert.match(table, /AUDIT OS \[RED\]/);
  assert.match(table, /PG_PITR_DRIFT/);
  assert.match(table, /DIFF \(GREEN -> RED\)/);
});

test('unreachable host (explicit or missing snapshot) fails closed with exit code 4', () => {
  const receipt = evaluateLiveAudit(
    SAMPLE_LIVE_ESTATE_MANIFEST,
    [{ ...healthyHostSnap('edge-us-box'), reachable: false, error: 'ssh timeout' }],
    [healthyEdgeSnap('app.example.com'), healthyEdgeSnap('portal.example.com')],
    NOW,
  );
  assert.equal(receipt.status, 'RED');
  assert.deepEqual(receipt.unreachableHosts, ['edge-us-box', 'core-eu-vps']);
  assert.equal(exitCodeForReceipt(receipt, false), 4);
  assert.equal(exitCodeForReceipt(receipt, true), 4);
  assert.equal(receipt.hosts[1]?.elapsedMs, 0);
  assert.match(receipt.hosts[1]?.findings[0]?.detail ?? '', /no snapshot/);
  assert.equal(receipt.summary.failCount, 2);
  assert.deepEqual(receipt.findings.map((f) => f.id), ['edge-us-box:L1:HOST_UNREACHABLE', 'core-eu-vps:L1:HOST_UNREACHABLE']);
  assert.deepEqual(receipt.hosts[0]?.layers.map((l) => [l.layer, l.status, l.failCount, l.warnCount]), [
    [1, 'RED', 1, 0],
    [2, 'AMBER', 0, 0],
    [3, 'AMBER', 0, 0],
    [4, 'AMBER', 0, 0],
    [6, 'AMBER', 0, 0],
  ]);
  const table = formatLiveAuditTable(receipt);
  assert.match(table, /-\s+-\s+420ms/);
});

test('parseLiveAuditArgs, filterManifestByHost, runLiveAudit, and runLiveAuditCli cover all flags and errors', async (t) => {
  const dir = makeTmp(t);
  const manifestPath = join(dir, 'estate.json');
  const prevPath = join(dir, 'prev.json');
  writeFileSync(manifestPath, JSON.stringify(SAMPLE_LIVE_ESTATE_MANIFEST));

  // parseLiveAuditArgs full coverage
  assert.deepEqual(parseLiveAuditArgs([]), {
    manifestPath: '',
    hostFilter: 'all',
    json: false,
    diffPath: null,
    strict: false,
    sample: false,
    help: false,
  });
  assert.equal(parseLiveAuditArgs(['--help']).help, true);
  assert.equal(parseLiveAuditArgs(['-h']).help, true);
  assert.equal(parseLiveAuditArgs(['--sample']).sample, true);
  assert.deepEqual(parseLiveAuditArgs(['--manifest', 'm.json', '--host', 'box1', '--json', '--diff', 'p.json', '--strict']), {
    manifestPath: 'm.json',
    hostFilter: 'box1',
    json: true,
    diffPath: 'p.json',
    strict: true,
    sample: false,
    help: false,
  });
  assert.throws(() => parseLiveAuditArgs(['--manifest']), /missing value for --manifest/);
  assert.throws(() => parseLiveAuditArgs(['--host']), /missing value for --host/);
  assert.throws(() => parseLiveAuditArgs(['--diff']), /missing value for --diff/);
  assert.throws(() => parseLiveAuditArgs(['--bogus']), /unknown flag: --bogus/);

  // filterManifestByHost
  assert.equal(filterManifestByHost(SAMPLE_LIVE_ESTATE_MANIFEST, 'all'), SAMPLE_LIVE_ESTATE_MANIFEST);
  assert.equal(filterManifestByHost(SAMPLE_LIVE_ESTATE_MANIFEST, ''), SAMPLE_LIVE_ESTATE_MANIFEST);
  const filtered = filterManifestByHost(SAMPLE_LIVE_ESTATE_MANIFEST, 'edge-us-box');
  assert.equal(filtered.hosts.length, 1);
  assert.equal(filtered.hosts[0]?.name, 'edge-us-box');
  assert.deepEqual(filtered.edge, []);
  assert.throws(() => filterManifestByHost(SAMPLE_LIVE_ESTATE_MANIFEST, 'missing-box'), /available: edge-us-box, core-eu-vps/);
  assert.throws(
    () => filterManifestByHost({ ...SAMPLE_LIVE_ESTATE_MANIFEST, hosts: [] }, 'missing-box'),
    /available: none/,
  );

  // runLiveAudit default nowMs
  const directReceipt = await runLiveAudit(filtered, {
    collect: async () => ({ hosts: [healthyHostSnap('edge-us-box')], edge: [] }),
  });
  assert.equal(directReceipt.status, 'GREEN');
  assert.ok(Number.isFinite(Date.parse(directReceipt.auditedAt)));

  // CLI --help and --sample and missing --manifest
  let helpOut = '';
  assert.equal(await runLiveAuditCli(['--help'], { writeOut: (s) => { helpOut += s; }, writeErr: () => {} }), 0);
  assert.equal(helpOut, LIVE_AUDIT_USAGE);
  assert.match(helpOut, /--manifest FILE/);
  assert.match(helpOut, /--sample\s+Print a generic/);
  assert.match(helpOut, /--host NAME\|all/);
  assert.match(helpOut, /--json\s+Emit redacted/);
  assert.match(helpOut, /--diff FILE\s+Compare against/);
  assert.match(helpOut, /--strict\s+Exit 1 on AMBER/);
  assert.match(helpOut, /Exit codes: 0=ok/);

  let sampleOut = '';
  assert.equal(await runLiveAuditCli(['--sample'], { writeOut: (s) => { sampleOut += s; }, writeErr: () => {} }), 0);
  assert.deepEqual(parseJson(sampleOut), SAMPLE_LIVE_ESTATE_MANIFEST);

  let missingErr = '';
  let missingErrCalls = 0;
  assert.equal(await runLiveAuditCli([], { writeOut: () => {}, writeErr: (s) => { missingErr += s; missingErrCalls += 1; } }), 2);
  assert.match(missingErr, /missing --manifest/);
  assert.doesNotMatch(missingErr, /ENOENT/);
  assert.equal(missingErrCalls, 1);

  // CLI --json without --diff, and non-strict AMBER returns 0
  let jsonNoDiff = '';
  const amberNonStrict = await runLiveAuditCli(
    ['--manifest', manifestPath, '--json'],
    {
      nowMs: NOW,
      collect: async () => ({
        hosts: [healthyHostSnap('edge-us-box'), healthyHostSnap('core-eu-vps')],
        edge: [healthyEdgeSnap('app.example.com'), { ...healthyEdgeSnap('portal.example.com'), headers: {} }],
      }),
      writeOut: (s) => { jsonNoDiff += s; },
      writeErr: () => {},
    },
  );
  assert.equal(amberNonStrict, 0);
  const parsedNoDiff = parseJson(jsonNoDiff) as Record<string, unknown>;
  assert.equal(parsedNoDiff['status'], 'AMBER');
  assert.equal('diff' in parsedNoDiff, false);

  // CLI --manifest + --json + --diff + --strict -> AMBER exits 1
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
  assert.equal(code, 1);
  const out = parseJson(stdout) as { status: string; diff: { newWarnings: unknown[] } };
  assert.equal(out.status, 'AMBER');
  assert.equal(out.diff.newWarnings.length, 1);

  // CLI table output (no --json) + --host filter + partial prior receipt parsing
  const partialPrevPath = join(dir, 'partial-prev.json');
  writeFileSync(partialPrevPath, JSON.stringify({
    schema: LIVE_AUDIT_SCHEMA,
    status: 'RED',
    findings: [
      null,
      { id: 'edge-us-box:L1:OLD', target: 'edge-us-box', layer: 'bad', severity: 'fail', code: 'OLD', detail: 'old fail' },
      { id: 'edge-us-box:L2:OLDW', severity: 'warn' },
    ],
  }));
  let tableOut = '';
  const tableCode = await runLiveAuditCli(
    ['--manifest', manifestPath, '--host', 'edge-us-box', '--diff', partialPrevPath],
    {
      nowMs: NOW,
      collect: async (m) => {
        assert.equal(m.hosts.length, 1);
        assert.equal(m.edge.length, 0);
        return { hosts: [healthyHostSnap('edge-us-box')], edge: [] };
      },
      writeOut: (s) => { tableOut += s; },
      writeErr: () => {},
    },
  );
  assert.equal(tableCode, 0);
  assert.match(tableOut, /AUDIT OS \[GREEN\]/);
  assert.match(tableOut, /DIFF \(RED -> GREEN\): \+0 fail, -1 fail, \+0 warn, -1 warn, 0 unchanged/);

  // Verify --json --diff preserves prior finding code & detail from parsePriorReceipt
  let jsonDiffOut = '';
  assert.equal(await runLiveAuditCli(
    ['--manifest', manifestPath, '--host', 'edge-us-box', '--json', '--diff', partialPrevPath],
    {
      nowMs: NOW,
      collect: async () => ({ hosts: [healthyHostSnap('edge-us-box')], edge: [] }),
      writeOut: (s) => { jsonDiffOut += s; },
      writeErr: () => {},
    },
  ), 0);
  const parsedDiff = parseJson(jsonDiffOut) as {
    diff: { resolvedFailures: readonly { id: string; target: string; layer: number; code: string; detail: string }[] };
  };
  assert.deepEqual(parsedDiff.diff.resolvedFailures, [
    { id: 'edge-us-box:L1:OLD', target: 'edge-us-box', layer: 1, severity: 'fail', code: 'OLD', detail: 'old fail' },
  ]);

  // Invalid --diff schema / status / collector throw -> exit 2
  const badDiff1 = join(dir, 'bad-diff-1.json');
  writeFileSync(badDiff1, JSON.stringify({ schema: 'wrong', findings: [] }));
  let badErr1 = '';
  assert.equal(await runLiveAuditCli(
    ['--manifest', manifestPath, '--diff', badDiff1],
    {
      nowMs: NOW,
      collect: async () => ({ hosts: [healthyHostSnap('edge-us-box'), healthyHostSnap('core-eu-vps')], edge: [] }),
      writeOut: () => {},
      writeErr: (s) => { badErr1 += s; },
    },
  ), 2);
  assert.match(badErr1, /--diff file must be a valid/);

  const badDiff2 = join(dir, 'bad-diff-2.json');
  writeFileSync(badDiff2, JSON.stringify({ schema: LIVE_AUDIT_SCHEMA, status: 'PURPLE', findings: [] }));
  let badErr2 = '';
  assert.equal(await runLiveAuditCli(
    ['--manifest', manifestPath, '--diff', badDiff2],
    {
      nowMs: NOW,
      collect: async () => ({ hosts: [healthyHostSnap('edge-us-box'), healthyHostSnap('core-eu-vps')], edge: [] }),
      writeOut: () => {},
      writeErr: (s) => { badErr2 += s; },
    },
  ), 2);
  assert.match(badErr2, /invalid status/);

  let errMsg = '';
  assert.equal(await runLiveAuditCli(
    ['--manifest', manifestPath],
    {
      collect: async () => { throw new Error('collector-boom'); },
      writeOut: () => {},
      writeErr: (s) => { errMsg += s; },
    },
  ), 2);
  assert.match(errMsg, /collector-boom/);
});
