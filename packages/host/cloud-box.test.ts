// cloud-box tests: verify zero-IAM SPOT plans, default --no-address NAT mode, opt-in $0-NAT STANDARD
// ephemeral IP mode with subnet validation, GCP --max-run-duration compute hard cap, and project fences.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  assertSafeSandboxProject,
  assertSafeSubnet,
  BOX_PROFILES,
  buildCloudBoxPlan,
  FENCED_ORG_SEGMENTS,
  MAX_RUN_DURATION_MAX_MINUTES,
  MAX_RUN_DURATION_MIN_MINUTES,
  type BoxNetworkMode,
} from './cloud-box.ts';

test('PLANTED: default networkMode emits --no-address and omits --network-interface and --max-run-duration', () => {
  const plan = buildCloudBoxPlan({ project: 'siso-sandbox-ci', name: 'worker-01', size: '16g' });
  assert.equal(plan.profile, BOX_PROFILES['16g']);
  assert.equal(plan.networkMode, 'nat');
  assert.equal(plan.subnet, 'default');
  assert.equal(plan.ttlMinutes, 120);
  assert.equal(plan.maxRunDurationSeconds, null);
  assert.equal(plan.estMaxCostCents, 12);
  assert.ok(plan.createArgs.includes('--no-address'), 'default nat mode must emit --no-address');
  assert.ok(
    !plan.createArgs.some((a) => a.startsWith('--network-interface=')),
    'default nat mode must not emit --network-interface',
  );
  assert.ok(
    !plan.createArgs.some((a) => a.startsWith('--max-run-duration=')),
    'omitted maxRunDurationMinutes must not emit --max-run-duration',
  );
  assert.ok(plan.createArgs.includes('--provisioning-model=SPOT'));
  assert.equal(plan.createArgs.filter((a) => a === '--instance-termination-action=DELETE').length, 1);
  assert.ok(plan.createArgs.includes('--no-service-account'));
  assert.ok(plan.createArgs.includes('--no-scopes'));
  assert.ok(plan.createArgs.some((a) => a.includes('systemd-run --on-active=120m /sbin/poweroff')));
  assert.deepEqual(plan.deleteArgs, [
    'compute',
    'instances',
    'delete',
    'worker-01',
    '--project=siso-sandbox-ci',
    '--zone=europe-west2-b',
    '--quiet',
  ]);
});

test('PLANTED: networkMode standard-ip emits STANDARD external IP on validated subnet and omits --no-address', () => {
  const defPlan = buildCloudBoxPlan({
    project: 'siso-sandbox-ci',
    name: 'worker-02',
    size: '32g',
    networkMode: 'standard-ip',
  });
  assert.equal(defPlan.networkMode, 'standard-ip');
  assert.equal(defPlan.subnet, 'default');
  assert.ok(
    defPlan.createArgs.includes('--network-interface=network-tier=STANDARD,subnet=default'),
    'standard-ip mode must emit STANDARD network tier on default subnet',
  );
  assert.ok(!defPlan.createArgs.includes('--no-address'), 'standard-ip mode must omit --no-address');

  const customPlan = buildCloudBoxPlan({
    project: 'siso-sandbox-ci',
    name: 'worker-03',
    size: '8g',
    zone: 'europe-southwest1-a',
    networkMode: 'standard-ip',
    subnet: 'ci-runner-subnet-1',
  });
  assert.equal(customPlan.subnet, 'ci-runner-subnet-1');
  assert.equal(customPlan.zone, 'europe-southwest1-a');
  assert.ok(
    customPlan.createArgs.includes('--network-interface=network-tier=STANDARD,subnet=ci-runner-subnet-1'),
  );
  assert.ok(!customPlan.createArgs.includes('--no-address'));

  const explicitNat = buildCloudBoxPlan({
    project: 'siso-sandbox-ci',
    name: 'worker-04',
    size: '8g',
    networkMode: 'nat',
  });
  assert.equal(explicitNat.networkMode, 'nat');
  assert.ok(explicitNat.createArgs.includes('--no-address'));
  assert.ok(!explicitNat.createArgs.some((a) => a.startsWith('--network-interface=')));
});

test('PLANTED: maxRunDurationMinutes emits GCP compute-level --max-run-duration=<N>s with DELETE and systemd TTL', () => {
  const plan = buildCloudBoxPlan({
    project: 'siso-sandbox-ci',
    name: 'worker-05',
    size: '32g',
    ttlMinutes: 90,
    maxRunDurationMinutes: 120,
  });
  assert.equal(plan.maxRunDurationSeconds, 7200);
  assert.equal(plan.estMaxCostCents, 28);
  assert.ok(plan.createArgs.includes('--max-run-duration=7200s'));
  assert.equal(plan.createArgs.filter((a) => a === '--instance-termination-action=DELETE').length, 1);
  assert.ok(plan.createArgs.some((a) => a.includes('systemd-run --on-active=90m /sbin/poweroff')));

  const minPlan = buildCloudBoxPlan({
    project: 'siso-sandbox-ci',
    name: 'worker-06',
    size: '8g',
    maxRunDurationMinutes: MAX_RUN_DURATION_MIN_MINUTES,
  });
  assert.equal(minPlan.maxRunDurationSeconds, MAX_RUN_DURATION_MIN_MINUTES * 60);
  assert.ok(minPlan.createArgs.includes(`--max-run-duration=${MAX_RUN_DURATION_MIN_MINUTES * 60}s`));

  const maxPlan = buildCloudBoxPlan({
    project: 'siso-sandbox-ci',
    name: 'worker-07',
    size: '8g',
    maxRunDurationMinutes: MAX_RUN_DURATION_MAX_MINUTES,
  });
  assert.equal(maxPlan.maxRunDurationSeconds, MAX_RUN_DURATION_MAX_MINUTES * 60);
  assert.ok(maxPlan.createArgs.includes(`--max-run-duration=${MAX_RUN_DURATION_MAX_MINUTES * 60}s`));
});

test('PLANTED: invalid subnet, invalid networkMode, and out-of-range maxRunDurationMinutes fail closed', () => {
  const badSubnets = [
    '',
    'default,network-tier=PREMIUM',
    'default;rm -rf /',
    '../etc',
    'Default',
    '-leading',
    'trailing-',
    'has space',
    'a'.repeat(64),
  ];
  for (const subnet of badSubnets) {
    assert.throws(() => assertSafeSubnet(subnet), /INVALID_GCP_SUBNET/, `expected subnet "${subnet}" to fail`);
    assert.throws(
      () => buildCloudBoxPlan({
        project: 'siso-sandbox-ci',
        name: 'worker-08',
        size: '8g',
        networkMode: 'standard-ip',
        subnet,
      }),
      /INVALID_GCP_SUBNET/,
    );
    assert.throws(
      () => buildCloudBoxPlan({
        project: 'siso-sandbox-ci',
        name: 'worker-08',
        size: '8g',
        networkMode: 'nat',
        subnet,
      }),
      /INVALID_GCP_SUBNET/,
    );
  }
  assert.doesNotThrow(() => assertSafeSubnet('a'));
  assert.doesNotThrow(() => assertSafeSubnet('default'));
  assert.doesNotThrow(() => assertSafeSubnet('a'.repeat(63)));

  const badDurations = [
    0,
    -1,
    -120,
    1.5,
    MAX_RUN_DURATION_MAX_MINUTES + 1,
    100_000,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ];
  for (const maxRunDurationMinutes of badDurations) {
    assert.throws(
      () => buildCloudBoxPlan({
        project: 'siso-sandbox-ci',
        name: 'worker-09',
        size: '8g',
        maxRunDurationMinutes,
      }),
      /INVALID_MAX_RUN_DURATION/,
      `expected maxRunDurationMinutes=${String(maxRunDurationMinutes)} to fail`,
    );
  }

  const asMode = (raw: string): BoxNetworkMode => raw as BoxNetworkMode;
  assert.throws(
    () => buildCloudBoxPlan({
      project: 'siso-sandbox-ci',
      name: 'worker-10',
      size: '8g',
      networkMode: asMode('public-premium'),
    }),
    /INVALID_NETWORK_MODE/,
  );

  assert.throws(
    () => buildCloudBoxPlan({ project: 'siso-sandbox-ci', name: 'BAD_BOX', size: '8g' }),
    /INVALID_BOX_NAME/,
  );
});

test('PLANTED: fenced-org and production-like project names remain strictly refused', () => {
  for (const proj of ['client-prod-main', 'production-ci', 'live-ops', 'billing-sandbox', 'master-ci']) {
    assert.throws(() => assertSafeSandboxProject(proj), /FORBIDDEN_PROJECT_FENCE/);
    assert.throws(
      () => buildCloudBoxPlan({ project: proj, name: 'worker-11', size: '8g', networkMode: 'standard-ip' }),
      /FORBIDDEN_PROJECT_FENCE/,
    );
  }
  assert.throws(() => assertSafeSandboxProject('UPPER-PROJECT'), /INVALID_GCP_PROJECT/);

  const fenced = new Set([createHash('sha256').update('acmeorg').digest('hex')]);
  assert.throws(
    () => assertSafeSandboxProject('acmeorg-dev-ci', fenced),
    /FORBIDDEN_PROJECT_FENCE: .*fenced org/,
  );
  assert.doesNotThrow(() => assertSafeSandboxProject('other-dev-ci', fenced));
  assert.equal(FENCED_ORG_SEGMENTS.size, 1);
});
