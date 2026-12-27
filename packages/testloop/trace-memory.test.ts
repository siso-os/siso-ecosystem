// Catches: V8 SlicedString/ConsString retention in ftrace parsers pinning multi-MB trace logs across an entire test run.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const TRACE_MODULE = pathToFileURL(join(import.meta.dirname, 'trace.ts')).href;

test('parseTrace, traceEffects, and nestedTracer detach kept strings from multi-MB ftrace logs', () => {
  const script = `
    import { nestedTracer, parseTrace, traceEffects } from ${JSON.stringify(TRACE_MODULE)};
    const root = '/ws/project';
    const makeLog = (n) => {
      const noise = ('O ' + root + '/node_modules/pkg-' + n + '/dist/file-' + n + '.js\\n').repeat(42_000);
      return Buffer.from(
        noise
        + 'O ' + root + '/src/module-' + n + '.ts\\n'
        + 'W ' + root + '/out/artifact-' + n + '.txt\\n'
        + 'N 192.0.2.' + ((n % 200) + 1) + ' port 443\\n'
        + 'X /opt/tools/run-' + n + '/ftrace\\n',
      ).toString('utf8');
    };
    const heap = () => { globalThis.gc(); globalThis.gc(); return process.memoryUsage().heapUsed; };
    const skip = (rel) => rel.startsWith('node_modules/');
    // Warm JIT and baseline before measuring 40 retained parse results.
    parseTrace(makeLog(999), root, skip);
    traceEffects(makeLog(999), root);
    nestedTracer(makeLog(999));
    const singleSize = makeLog(0).length;
    const before = heap();
    const kept = Array.from({ length: 40 }, (_, n) => {
      const raw = makeLog(n);
      return {
        inputs: parseTrace(raw, root, skip),
        effects: traceEffects(raw, root),
        nested: nestedTracer(raw),
      };
    });
    const grew = heap() - before;
    const sample = kept[7];
    process.stdout.write(JSON.stringify({ singleSize, grew, count: kept.length, sample }) + '\\n');
  `;

  const r = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(r.status, 0, `child failed (status=${String(r.status)}): ${r.stderr}`);
  const parsed: unknown = JSON.parse(r.stdout.trim());
  assert.ok(typeof parsed === 'object' && parsed !== null);
  const { singleSize, grew, count, sample } = parsed as {
    singleSize: number;
    grew: number;
    count: number;
    sample: {
      inputs: readonly { path: string; kind: string }[];
      effects: { writes: readonly string[]; machines: readonly string[]; complete: boolean };
      nested: string | null;
    };
  };

  assert.equal(count, 40);
  assert.ok(singleSize > 2_000_000, `expected >2 MB synthetic log, got ${String(singleSize)}`);
  assert.deepEqual(sample.inputs, [{ path: 'src/module-7.ts', kind: 'O' }]);
  assert.deepEqual(sample.effects, {
    writes: ['out/artifact-7.txt'],
    machines: ['192.0.2.8 port 443'],
    complete: true,
  });
  assert.equal(sample.nested, '/opt/tools/run-7/ftrace');
  assert.ok(
    grew < 5 * singleSize,
    `40 logs of ${String(singleSize)} bytes retained ${String(grew)} bytes (>= 5x single log; V8 SlicedString leak)`,
  );
});
