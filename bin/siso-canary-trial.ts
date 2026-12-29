#!/usr/bin/env node
// Try this checkout against trusted consumer checks and a staged real-consumer contract fixture.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  OUTCOME_RECEIPT_SCHEMA,
  formatOutcomeReceiptLine,
  isRecord,
  parseJson,
  validateOutcomeReceipt,
  type OutcomeReceipt,
} from '../packages/contract/contract.api.ts';

const root = resolve(import.meta.dirname, '..');
const fixture = resolve(root, 'test/fixtures/canary/consumer.json');
const named = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

export interface CanaryCheckResult {
  readonly consumer: string;
  readonly check: string;
  readonly verdict: 'pass' | 'refused';
  readonly exit: number | null;
  readonly stdoutTail: string;
  readonly error?: string;
}

function checks(file: string) {
  const doc: unknown = parseJson(readFileSync(file, 'utf8'));
  if (!isRecord(doc) || !Array.isArray(doc['consumers']) || !doc['consumers'].length) throw new Error('expected consumers');
  return doc['consumers'].flatMap((app: unknown) => {
    if (!isRecord(app)) throw new Error('invalid consumer');
    const { name, cwd, checks: list } = app;
    if (!named(name) || !named(cwd) || !Array.isArray(list) || !list.length) throw new Error('expected name, cwd and checks');
    return list.map((row: unknown) => {
      if (!isRecord(row) || !named(row['name'])) throw new Error('expected a named check');
      const args = row['command'];
      if (!Array.isArray(args) || !named(args[0]) || !args.every(a => typeof a === 'string')) throw new Error('expected command array');
      const command = args.map((arg: string) => arg.replaceAll('{bedrock}', () => root));
      return { consumer: name, check: row['name'], cwd: resolve(dirname(file), cwd), command };
    });
  });
}

function consumerProbeSource(bedrockRoot: string, plantedBreak: boolean): string {
  const contractDoor = pathToFileURL(join(bedrockRoot, 'packages/contract/index.ts')).href;
  const contractApi = pathToFileURL(join(bedrockRoot, 'packages/contract/contract.api.ts')).href;
  const testloopDoor = pathToFileURL(join(bedrockRoot, 'packages/testloop/index.ts')).href;
  const ciDoor = pathToFileURL(join(bedrockRoot, 'packages/ci/index.ts')).href;
  const planted = plantedBreak ? 'true' : 'false';
  return [
    "import assert from 'node:assert/strict';",
    `import { ok, err, invariant, must } from ${JSON.stringify(contractDoor)};`,
    `import { OUTCOME_RECEIPT_SCHEMA, findSecrets, formatOutcomeReceiptLine, validateOutcomeReceipt } from ${JSON.stringify(contractApi)};`,
    `import { makeGraph } from ${JSON.stringify(testloopDoor)};`,
    `import { LocalEngine } from ${JSON.stringify(ciDoor)};`,
    '',
    'const dir = process.cwd();',
    'assert.equal(must(ok(42)), 42);',
    "assert.equal(err('bad').ok, false);",
    "invariant(true, 'healthy invariant');",
    "assert.throws(() => invariant(false, 'broken invariant'));",
    "assert.deepEqual(findSecrets('clean consumer payload'), []);",
    "const synth = ['ghp', '_'].join('') + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8';",
    'assert.equal(findSecrets(synth).length, 1);',
    '',
    'const validReceipt = validateOutcomeReceipt({',
    '  schema: OUTCOME_RECEIPT_SCHEMA,',
    "  ts: '2026-12-29T16:00:00Z',",
    "  repo: 'siso-os/siso-ecosystem',",
    "  head_sha: '0123456789abcdef',",
    "  role: 'canary',",
    "  verdict: 'pass',",
    "  gate: 'consumer-contracts',",
    '  duration_ms: 10,',
    '  checks_passed: 8,',
    '  checks_failed: 0,',
    '});',
    'assert.equal(validReceipt.ok, true);',
    'if (!validReceipt.ok) throw new Error(validReceipt.error);',
    'const line = formatOutcomeReceiptLine(validReceipt.value);',
    "assert.equal(line.includes('\\n'), false);",
    '',
    `if (${planted}) {`,
    '  const broken = validateOutcomeReceipt({',
    '    schema: OUTCOME_RECEIPT_SCHEMA,',
    "    ts: '2026-12-29T16:00:00Z',",
    "    repo: 'siso-os/siso-ecosystem',",
    "    head_sha: '0123456789abcdef',",
    "    role: 'canary',",
    "    verdict: 'fail',",
    "    gate: 'consumer-contracts',",
    '    duration_ms: 1,',
    '    checks_passed: 0,',
    '    checks_failed: 1,',
    '    reason: `planted leak ${synth}`,',
    '  });',
    '  if (!broken.ok) {',
    '    process.stderr.write(`REFUSE: planted contract break rejected (${broken.error})\\n`);',
    '    process.exit(1);',
    '  }',
    '  throw new Error("planted contract break was not refused");',
    '}',
    '',
    "const graph = makeGraph(dir).closure('src/math.test.ts');",
    "assert.ok(graph.files.includes('src/math.ts'), 'makeGraph must trace consumer import edge');",
    '',
    'const adapter = {',
    '  createPlanner() {',
    '    return {',
    "      graph: () => ({ files: ['src/math.ts'], tests: ['src/math.test.ts'], edges: [['src/math.test.ts', 'src/math.ts']] }),",
    "      plan: () => ({ mode: 'affected', tests: ['src/math.test.ts'], shadow: [], reasons: [] }),",
    '    };',
    '  },',
    "  command: () => ({ args: ['-e', 'process.exit(0)'] }),",
    '};',
    "const engine = new LocalEngine(dir, 'HEAD', adapter);",
    "const planned = await engine.request('plan');",
    "assert.equal(planned.schema, 'siso.ci-local/1');",
    "assert.equal(planned.status, 'planned');",
    "process.stdout.write('canary consumer-contracts OK (8/8 exports verified)\\n');",
    '',
  ].join('\n');
}

/** Stage a realistic consumer checkout and verify Bedrock's real contract/testloop/ci exports (or a planted break). */
export function runConsumerContractTrial(options: { readonly bedrockRoot?: string; readonly plantedBreak?: boolean } = {}): CanaryCheckResult {
  const bedrockRoot = resolve(options.bedrockRoot ?? root);
  const plantedBreak = options.plantedBreak === true;
  const stage = mkdtempSync(join(tmpdir(), 'bedrock-canary-'));
  try {
    mkdirSync(join(stage, 'src'), { recursive: true });
    writeFileSync(join(stage, 'package.json'), JSON.stringify({ name: 'canary-consumer', type: 'module' }, null, 2) + '\n');
    writeFileSync(join(stage, 'src/math.ts'), 'export const add = (a: number, b: number): number => a + b;\n');
    writeFileSync(join(stage, 'src/math.test.ts'), "import { add } from './math.ts';\nexport const sum = add(2, 3);\n");
    writeFileSync(join(stage, 'probe.ts'), consumerProbeSource(bedrockRoot, plantedBreak));
    const git = (args: readonly string[]) => spawnSync('git', ['-C', stage, ...args], { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' });
    const init = git(['init', '-q', '-b', 'main']);
    if (init.status !== 0) {
      return {
        consumer: 'consumer-contracts', check: 'exports-contract', verdict: 'refused',
        exit: init.status, stdoutTail: '', error: init.stderr || 'git init failed',
      };
    }
    git(['add', '.']);
    const commit = git(['-c', 'user.name=canary', '-c', 'user.email=canary@localhost.invalid', 'commit', '-qm', 'init']);
    if (commit.status !== 0) {
      return {
        consumer: 'consumer-contracts', check: 'exports-contract', verdict: 'refused',
        exit: commit.status, stdoutTail: '', error: commit.stderr || 'git commit failed',
      };
    }

    const run = spawnSync(process.execPath, [join(stage, 'probe.ts')], {
      cwd: stage,
      env: { ...process.env, BEDROCK_ROOT: bedrockRoot, TZ: 'UTC' },
      encoding: 'utf8',
      timeout: 60_000,
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
    });
    const verdict = run.status === 0 && !run.error ? 'pass' : 'refused';
    const base: CanaryCheckResult = {
      consumer: 'consumer-contracts',
      check: plantedBreak ? 'planted-break' : 'exports-contract',
      verdict,
      exit: run.status,
      stdoutTail: (run.stdout ?? '').slice(-2048),
    };
    if (verdict === 'pass') return base;
    const error = run.error?.message ?? run.signal ?? (run.stderr?.slice(-2048) || `exit ${String(run.status)}`);
    return { ...base, error };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function headSha(): string {
  const res = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL' });
  const raw = (res.stdout ?? '').trim().toLowerCase();
  return /^[0-9a-f]{7,64}$/.test(raw) ? raw : '0000000';
}

function buildReceipt(
  gate: string, verdict: 'pass' | 'fail' | 'refused', passed: number, failed: number, durationMs: number, reason?: string,
): { receipt: OutcomeReceipt; receiptLine: string } {
  const candidate = {
    schema: OUTCOME_RECEIPT_SCHEMA,
    ts: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    repo: 'siso-os/siso-ecosystem',
    head_sha: headSha(),
    role: 'canary',
    verdict,
    gate,
    duration_ms: Math.max(0, Math.round(durationMs)),
    checks_passed: passed,
    checks_failed: failed,
    ...(reason ? { reason } : {}),
  };
  const checked = validateOutcomeReceipt(candidate);
  if (!checked.ok) throw new Error(checked.error);
  return { receipt: checked.value, receiptLine: formatOutcomeReceiptLine(checked.value) };
}

function runManifest(file: string): CanaryCheckResult[] {
  return checks(resolve(file)).map(({ consumer, check, cwd, command }) => {
    const [program, ...args] = command;
    const run = spawnSync(program === 'node' ? process.execPath : program ?? '', args, {
      cwd, env: { ...process.env, BEDROCK_ROOT: root, TZ: 'UTC' }, encoding: 'utf8',
      timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
    });
    const verdict = run.status === 0 && !run.error ? 'pass' : 'refused';
    const result: CanaryCheckResult = { consumer, check, verdict, exit: run.status, stdoutTail: (run.stdout ?? '').slice(-2048) };
    if (verdict === 'pass') return result;
    const error = run.error?.message ?? run.signal ?? (run.stderr?.slice(-2048) || `exit ${String(run.status)}`);
    return { ...result, error };
  });
}

export function main(argv: readonly string[]): number {
  const started = performance.now();
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        manifest: { type: 'string' },
        'self-test-planted-break': { type: 'boolean', default: false },
      },
    });

    if (values['self-test-planted-break']) {
      const planted = runConsumerContractTrial({ plantedBreak: true });
      const caught = planted.verdict === 'refused' && planted.exit !== 0 && (planted.error ?? '').includes('REFUSE');
      const { receipt, receiptLine } = buildReceipt(
        'bedrock-canary/self-test-planted-break',
        caught ? 'pass' : 'refused',
        caught ? 1 : 0,
        caught ? 0 : 1,
        performance.now() - started,
        caught ? 'planted contract break refused with non-zero exit' : 'planted contract break was not refused',
      );
      process.stdout.write(JSON.stringify({
        mode: 'self-test-planted-break',
        verdict: caught ? 'pass' : 'refused',
        plantedBreakCaught: caught,
        plantedVerdict: planted.verdict,
        plantedExit: planted.exit,
        plantedError: planted.error ?? null,
        receipt,
        receiptLine,
      }) + '\n');
      return caught ? 0 : 1;
    }

    const explicitManifest = values.manifest ?? process.env['SISO_CANARY_MANIFEST'];
    if (explicitManifest !== undefined) {
      const results = runManifest(explicitManifest);
      const report = { verdict: results.every(r => r.verdict === 'pass') ? 'pass' : 'refused', results };
      process.stdout.write(JSON.stringify(report) + '\n');
      return report.verdict === 'pass' ? 0 : 1;
    }

    const results = [...runManifest(fixture), runConsumerContractTrial({ plantedBreak: false })];
    const verdict = results.every(r => r.verdict === 'pass') ? 'pass' : 'refused';
    const passed = results.filter(r => r.verdict === 'pass').length;
    const failed = results.length - passed;
    const { receipt, receiptLine } = buildReceipt('bedrock-canary', verdict, passed, failed, performance.now() - started);
    process.stdout.write(JSON.stringify({ verdict, results, receipt, receiptLine }) + '\n');
    return verdict === 'pass' ? 0 : 1;
  } catch (e) {
    process.stdout.write(JSON.stringify({ verdict: 'refused', results: [], error: e instanceof Error ? e.message : 'invalid manifest' }) + '\n');
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
