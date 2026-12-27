import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson } from '../contract/contract.api.ts';
import {
  EGRESS_TRAP_PATH,
  normalizeProbeFindings,
  ORIGINAL_HOST_HEADER,
  parseEgressLog,
  runProdBootProbe,
} from './prod-boot-probe.ts';

function startLoopbackFake(): Promise<{
  readonly port: number;
  readonly seen: Array<{ method: string | undefined; url: string | undefined; originalHost: string | undefined }>;
  close(): Promise<void>;
}> {
  const seen: Array<{ method: string | undefined; url: string | undefined; originalHost: string | undefined }> = [];
  const server = createServer((req, res) => {
    const headerVal = req.headers[ORIGINAL_HOST_HEADER];
    seen.push({
      method: req.method,
      url: req.url,
      originalHost: typeof headerVal === 'string' ? headerVal : undefined,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, originalHost: headerVal ?? null }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      assert.ok(addr !== null && typeof addr === 'object');
      resolve({
        port: addr.port,
        seen,
        close: () =>
          new Promise<void>((res) => {
            server.close(() => {
              res();
            });
          }),
      });
    });
  });
}

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'siso-egress-test-'));
  return fn(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

test('egress trap redirects mapped fetch/http/https hosts to loopback fake with original-host header and passes loopback', async () => {
  const fake = await startLoopbackFake();
  try {
    await withTempDir(async (dir) => {
      const script = join(dir, 'mapped-child.mjs');
      writeFileSync(
        script,
        [
          "import http from 'node:http';",
          "import https from 'node:https';",
          `const direct = await fetch('http://127.0.0.1:${fake.port}/direct').then((r) => r.json());`,
          "const mappedFetch = await fetch('https://api.service.example/v1/items?x=1').then((r) => r.json());",
          "const mappedHttp = await new Promise((resolve, reject) => {",
          "  const req = http.get('http://billing.service.example/status', (res) => {",
          "    let buf = ''; res.on('data', (c) => { buf += c; }); res.on('end', () => resolve(JSON.parse(buf)));",
          '  });',
          "  req.on('error', reject);",
          '});',
          "const mappedHttps = await new Promise((resolve, reject) => {",
          "  const req = https.request({ hostname: 'auth.service.example', port: 443, path: '/verify', method: 'POST' }, (res) => {",
          "    let buf = ''; res.on('data', (c) => { buf += c; }); res.on('end', () => resolve(JSON.parse(buf)));",
          '  });',
          "  req.on('error', reject); req.end();",
          '});',
          'console.log(JSON.stringify({ direct, mappedFetch, mappedHttp, mappedHttps }));',
        ].join('\n'),
        'utf8',
      );

      const probe = await runProdBootProbe({
        entry: script,
        egressMap: {
          'api.service.example': `http://127.0.0.1:${fake.port}`,
          'billing.service.example': `http://127.0.0.1:${fake.port}`,
          'auth.service.example': `http://127.0.0.1:${fake.port}`,
        },
      });

      assert.equal(probe.ok, true, `unexpected findings: ${JSON.stringify(probe.findings)} stderr: ${probe.stderr}`);
      assert.equal(probe.exitCode, 0);
      assert.equal(probe.events.filter((e) => e.event === 'UNMAPPED_REFUSED').length, 0);
      assert.equal(probe.events.filter((e) => e.event === 'MAPPED_REDIRECT').length, 3);

      const out = parseJson(probe.stdout.trim()) as {
        direct: { originalHost: string | null };
        mappedFetch: { originalHost: string | null };
        mappedHttp: { originalHost: string | null };
        mappedHttps: { originalHost: string | null };
      };
      assert.equal(out.direct.originalHost, null);
      assert.equal(out.mappedFetch.originalHost, 'api.service.example');
      assert.equal(out.mappedHttp.originalHost, 'billing.service.example');
      assert.equal(out.mappedHttps.originalHost, 'auth.service.example');

      assert.equal(fake.seen.length, 4);
      assert.equal(fake.seen[1]?.url, '/v1/items?x=1');
      assert.equal(fake.seen[1]?.originalHost, 'api.service.example');
      assert.equal(fake.seen[2]?.url, '/status');
      assert.equal(fake.seen[2]?.originalHost, 'billing.service.example');
      assert.equal(fake.seen[3]?.url, '/verify');
      assert.equal(fake.seen[3]?.method, 'POST');
      assert.equal(fake.seen[3]?.originalHost, 'auth.service.example');
    });
  } finally {
    await fake.close();
  }
});

test('egress trap blocks unmapped fetch, http, https, and tls attempts and logs UNMAPPED_REFUSED JSONL', async () => {
  await withTempDir(async (dir) => {
    const script = join(dir, 'unmapped-child.mjs');
    writeFileSync(
      script,
      [
        "import http from 'node:http';",
        "import https from 'node:https';",
        "import tls from 'node:tls';",
        'const results = {};',
        "for (const [name, fn] of [",
        "  ['fetch', () => fetch('https://unmapped.example/secret')],",
        "  ['http', () => http.get('http://unmapped.example/a')],",
        "  ['https', () => https.request({ hostname: 'unmapped.example', port: 443, path: '/b' })],",
        "  ['tls', () => tls.connect({ host: 'unmapped.example', port: 443 })],",
        ']) {',
        '  try { await fn(); results[name] = "ALLOWED"; }',
        '  catch (e) { results[name] = e && e.code ? e.code : String(e); }',
        '}',
        'console.log(JSON.stringify(results));',
      ].join('\n'),
      'utf8',
    );

    const probe = await runProdBootProbe({ entry: script, egressMap: {} });
    assert.equal(probe.ok, false);
    assert.equal(probe.exitCode, 0);

    const results = parseJson(probe.stdout.trim()) as Record<string, string>;
    assert.equal(results['fetch'], 'UNMAPPED_REFUSED');
    assert.equal(results['http'], 'UNMAPPED_REFUSED');
    assert.equal(results['https'], 'UNMAPPED_REFUSED');
    assert.equal(results['tls'], 'UNMAPPED_REFUSED');

    const refused = probe.events.filter((e) => e.event === 'UNMAPPED_REFUSED');
    assert.deepEqual(
      refused.map((e) => e.transport).toSorted(),
      ['fetch', 'http', 'https', 'tls'],
    );
    assert.equal(
      probe.findings.filter((f) => f.code === 'UNMAPPED_EGRESS_REFUSED').length,
      4,
    );
  });
});

test('egress trap rejects loopback-lookalike hosts and non-loopback map targets', async () => {
  await withTempDir(async (dir) => {
    const script = join(dir, 'lookalike-child.mjs');
    writeFileSync(
      script,
      [
        "import http from 'node:http';",
        'let errCode = "NONE";',
        "try { http.get('http://127.0.0.1.attacker.example/x'); } catch (e) { errCode = e.code; }",
        'console.log(errCode);',
      ].join('\n'),
      'utf8',
    );
    const probe = await runProdBootProbe({ entry: script });
    assert.equal(probe.ok, false);
    assert.equal(probe.stdout.trim(), 'UNMAPPED_REFUSED');

    const badMapScript = join(dir, 'bad-map.mjs');
    writeFileSync(badMapScript, 'console.log("should-not-run");\n', 'utf8');
    const badMapProbe = await runProdBootProbe({
      entry: badMapScript,
      egressMap: { 'api.service.example': 'http://198.51.100.10:8080' },
    });
    assert.equal(badMapProbe.ok, false);
    assert.equal(badMapProbe.stdout.trim(), '');
    assert.match(badMapProbe.stderr, /must be loopback/);
  });
});

test('prod-boot-probe produces deterministic normalized findings and cleans up child + temp log', async () => {
  await withTempDir(async (dir) => {
    const script = join(dir, 'det-child.mjs');
    const detLogPathFile = join(dir, 'det-log-path.txt');
    writeFileSync(
      script,
      [
        "import { writeFileSync } from 'node:fs';",
        "import http from 'node:http';",
        "import tls from 'node:tls';",
        `writeFileSync(${JSON.stringify(detLogPathFile)}, process.env.SISO_EGRESS_LOG ?? '', 'utf8');`,
        "try { tls.connect({ host: 'z.example', port: 443 }); } catch {}",
        "try { http.get('http://a.example/x'); } catch {}",
        "try { http.get('http://a.example/y'); } catch {}",
      ].join('\n'),
      'utf8',
    );

    const r1 = await runProdBootProbe({ entry: script });
    const detLogPath = readFileSync(detLogPathFile, 'utf8');
    assert.ok(detLogPath.length > 0);
    assert.equal(existsSync(detLogPath), false, 'temp egress log must be cleaned up unconditionally');
    const r2 = await runProdBootProbe({ entry: script });
    assert.deepEqual(r1.findings, r2.findings);
    assert.deepEqual(r1.events.map((e) => e.host), ['z.example', 'a.example', 'a.example']);
    assert.equal(r1.findings.length, 2);
    assert.equal(r1.findings[0]?.host, 'a.example');
    assert.equal(r1.findings[1]?.host, 'z.example');

    const eventsA = parseEgressLog(
      [
        '{"event":"UNMAPPED_REFUSED","transport":"tls","protocol":"tls:","host":"z.example","port":443,"ts":1}',
        '{"event":"UNMAPPED_REFUSED","transport":"http","protocol":"http:","host":"a.example","port":80,"ts":999}',
      ].join('\n'),
    );
    const eventsB = parseEgressLog(
      [
        '{"event":"UNMAPPED_REFUSED","transport":"http","protocol":"http:","host":"a.example","port":80,"ts":5000}',
        '{"event":"UNMAPPED_REFUSED","transport":"tls","protocol":"tls:","host":"z.example","port":443,"ts":2}',
      ].join('\n'),
    );
    assert.deepEqual(
      normalizeProbeFindings(eventsA, 0, null, false),
      normalizeProbeFindings(eventsB, 0, null, false),
    );

    // Timeout path kills child and still returns deterministic finding (and removes temp log if created).
    const hangScript = join(dir, 'hang-child.mjs');
    const logPathFile = join(dir, 'log-path.txt');
    writeFileSync(
      hangScript,
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(logPathFile)}, process.env.SISO_EGRESS_LOG ?? '', 'utf8');`,
        'setInterval(() => {}, 10_000);',
      ].join('\n'),
      'utf8',
    );
    const timed = await runProdBootProbe({ entry: hangScript, timeoutMs: 800 });
    assert.equal(timed.ok, false);
    assert.equal(timed.timedOut, true);
    assert.ok(timed.findings.some((f) => f.code === 'CHILD_TIMEOUT'));
    if (existsSync(logPathFile)) {
      const childLogPath = readFileSync(logPathFile, 'utf8');
      assert.equal(existsSync(childLogPath), false, 'temp egress log must be cleaned up on timeout');
    }
    assert.ok(existsSync(EGRESS_TRAP_PATH));
  });
});
