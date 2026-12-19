import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAgentBrowserDriver,
  parseAgentBrowserRefs,
  probeAgentBrowser,
  type AgentBrowserRunner,
} from './agent-browser-driver.ts';
import { runCli } from './siso-ui.ts';

test('agent-browser-driver refuses LIVE, prod and unknown hosts with ZERO process spawn', async () => {
  const calls: Array<{ bin: string; args: readonly string[] }> = [];
  const runner: AgentBrowserRunner = (bin, args) => {
    calls.push({ bin, args });
    return Promise.resolve({ code: 0, stdout: '', stderr: '' });
  };
  const driver = createAgentBrowserDriver({ runner, session: 's1' });
  assert.equal(driver.name, 'agent-browser');
  await driver.close();
  assert.equal(calls.length, 0, 'close before goto must not spawn');
  for (const bad of ['https://prod.example.com/', 'https://app.company.net/board', 'http://8.8.8.8/']) {
    await assert.rejects(() => driver.goto(bad), /REFUSED/);
  }
  assert.equal(calls.length, 0, 'blocked origins must never spawn agent-browser');
});

test('agent-browser-driver binds --allowed-domains, parses both ref formats, clicks, diffs and surfaces errors', async () => {
  const calls: Array<readonly string[]> = [];
  const SNAP = [
    '- navigation "Main":',
    '  - tab "Workloads" [ref=e14]',
    '  - tab "Active Alerts" [ref=e15]',
    '- button "Acknowledge ALRT-901" [ref=e308]',
    '@e9 link "Docs"',
  ].join('\n');
  const DIFF = '+ - status "Alert acknowledged: ALRT-901"\n- - button "Acknowledge ALRT-901" [ref=e308]\n';
  const runner: AgentBrowserRunner = (_bin, args) => {
    calls.push(args);
    if (args.includes('snapshot') && args.includes('diff')) return Promise.resolve({ code: 0, stdout: DIFF, stderr: '' });
    if (args.includes('snapshot')) return Promise.resolve({ code: 0, stdout: SNAP, stderr: '' });
    if (args.includes('eval')) return Promise.resolve({ code: 0, stdout: '"<html><body>ok</body></html>"\n', stderr: '' });
    return Promise.resolve({ code: 0, stdout: 'ok\n', stderr: '' });
  };

  const driver = createAgentBrowserDriver({ runner, session: 'test-sess' });
  await driver.goto('http://127.0.0.1:8790/board/');
  assert.equal(driver.url(), 'http://127.0.0.1:8790/board/');
  assert.deepEqual(calls[0], ['--session', 'test-sess', '--allowed-domains', '127.0.0.1', 'open', 'http://127.0.0.1:8790/board/']);
  const refs = parseAgentBrowserRefs(await driver.snapshotInteractive());
  assert.deepEqual(refs, [
    { ref: '@e14', role: 'tab', name: 'Workloads' },
    { ref: '@e15', role: 'tab', name: 'Active Alerts' },
    { ref: '@e308', role: 'button', name: 'Acknowledge ALRT-901' },
    { ref: '@e9', role: 'link', name: 'Docs' },
  ]);
  await driver.click({ role: 'tab', name: 'Active Alerts', index: 0 });
  assert.deepEqual(calls.at(-1), ['--session', 'test-sess', 'click', '@e15']);
  await driver.clickRef('e308');
  assert.deepEqual(calls.at(-1), ['--session', 'test-sess', 'click', '@e308']);
  await assert.rejects(() => driver.clickRef('bad-ref'), /invalid ref/);
  await assert.rejects(() => driver.click({ role: 'button', name: 'Missing', index: 0 }), /no button "Missing"/);
  assert.equal(await driver.diffSnapshot(), DIFF);
  assert.equal(await driver.content(), '<html><body>ok</body></html>');
  await driver.close();
  assert.deepEqual(calls.at(-1), ['--session', 'test-sess', 'close']);

  const failCalls: Array<readonly string[]> = [];
  const failing = createAgentBrowserDriver({
    session: 'fail-sess',
    runner: (_bin, args) => {
      failCalls.push(args);
      if (args.includes('open')) return Promise.resolve({ code: 1, stdout: '', stderr: 'domain blocked' });
      return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    },
  });
  await assert.rejects(() => failing.goto('http://127.0.0.1:8790/'), /siso-ui\(agent-browser\): domain blocked/);
  assert.deepEqual(failCalls.at(-1), ['--session', 'fail-sess', 'close']);
});

test('siso-ui CLI with --driver agent-browser uses compact interactive snapshot and diff snapshot', async () => {
  const SNAP = '- button "Submit" [ref=e5]\n- link "Orders" [ref=e6]\n';
  const DIFF = '+ - heading "Submitted" [level=1]\n';
  const runner: AgentBrowserRunner = (_bin, args) => {
    if (args.includes('diff')) return Promise.resolve({ code: 0, stdout: DIFF, stderr: '' });
    if (args.includes('snapshot')) return Promise.resolve({ code: 0, stdout: SNAP, stderr: '' });
    return Promise.resolve({ code: 0, stdout: '', stderr: '' });
  };
  let out = '';
  let err = '';
  const code = await runCli(
    ['snapshot', '--driver', 'agent-browser', '--url', 'http://127.0.0.1:8790/'],
    {
      out: (s) => { out += s; },
      err: (s) => { err += s; },
      makeDriver: () => Promise.resolve(createAgentBrowserDriver({ runner, session: 'cli-1' })),
      fetch: () => Promise.reject(new Error('should not fetch')),
    },
  );
  assert.equal(code, 0, err);
  assert.ok(out.includes('[ref=e5]'), out);

  let clickOut = '';
  const clickCode = await runCli(
    ['aria-click', '--driver', 'agent-browser', '--url', 'http://127.0.0.1:8790/', '--name', 'Submit'],
    {
      out: (s) => { clickOut += s; },
      err: (s) => { err += s; },
      makeDriver: () => Promise.resolve(createAgentBrowserDriver({ runner, session: 'cli-2' })),
      fetch: () => Promise.reject(new Error('should not fetch')),
    },
  );
  assert.equal(clickCode, 0, err);
  assert.ok(clickOut.includes('Submitted'), clickOut);
});

test('probeAgentBrowser and real subprocess runner report version, missing binary (ENOENT) and non-zero exits', async () => {
  const seen: Array<{ bin: string; args: readonly string[] }> = [];
  const ok = await probeAgentBrowser({
    runner: (bin, args) => {
      seen.push({ bin, args });
      return Promise.resolve({ code: 0, stdout: 'agent-browser 0.45.0\n', stderr: '' });
    },
  });
  assert.equal(ok, 'agent-browser 0.45.0');
  assert.deepEqual(seen[0], { bin: 'agent-browser', args: ['--version'] });
  const miss = await probeAgentBrowser({
    runner: () => Promise.resolve({ code: 127, stdout: '', stderr: 'not found' }),
  });
  assert.equal(miss, null);

  // Real default makeExecRunner paths: success (node --version), ENOENT missing binary, and non-zero exit code.
  const realNode = await probeAgentBrowser({ bin: process.execPath });
  assert.match(realNode ?? '', /^v\d+\.\d+\.\d+/);
  const realMissing = await probeAgentBrowser({ bin: 'definitely-no-such-agent-browser-bin-xyz' });
  assert.equal(realMissing, null);
  const missingDriver = createAgentBrowserDriver({ bin: 'definitely-no-such-agent-browser-bin-xyz', session: 'no-bin' });
  await assert.rejects(() => missingDriver.goto('http://127.0.0.1:9/'), /agent-browser is MISSING/);
  const badExitDriver = createAgentBrowserDriver({ bin: process.execPath, session: 'bad-flag' });
  await assert.rejects(() => badExitDriver.goto('http://127.0.0.1:9/'), /siso-ui\(agent-browser\):/);
});

test('agent-browser-driver supports snapshotFull, errors, evalJs and setViewport', async () => {
  const calls: Array<readonly string[]> = [];
  const runner: AgentBrowserRunner = (_bin, args) => {
    calls.push(args);
    if (args.includes('errors') && args.includes('--clear')) return Promise.resolve({ code: 0, stdout: '✓ Page errors cleared\n', stderr: '' });
    if (args.includes('errors')) return Promise.resolve({ code: 0, stdout: '✗ Error: boom\n', stderr: '' });
    if (args.includes('eval')) return Promise.resolve({ code: 0, stdout: '"{\\"ok\\":true}"\n', stderr: '' });
    if (args.includes('snapshot') && !args.includes('-i')) return Promise.resolve({ code: 0, stdout: '- heading "Hi" [ref=e1]\n', stderr: '' });
    return Promise.resolve({ code: 0, stdout: '✓ Done\n', stderr: '' });
  };
  const d = createAgentBrowserDriver({ runner, session: 'ext-1' });
  await d.goto('http://127.0.0.1:8790/');
  assert.equal(await d.snapshotFull(), '- heading "Hi" [ref=e1]\n');
  assert.deepEqual(calls.at(-1), ['--session', 'ext-1', 'snapshot']);
  await d.setViewport(390, 844);
  assert.deepEqual(calls.at(-1), ['--session', 'ext-1', 'set', 'viewport', '390', '844']);
  assert.equal(await d.evalJs('JSON.stringify({ok:true})'), '{"ok":true}');
  assert.equal(await d.errors(), '✗ Error: boom\n');
  await d.errors({ clear: true });
  assert.deepEqual(calls.at(-1), ['--session', 'ext-1', 'errors', '--clear']);
  await d.close();
});

test('siso-ui aria-click with agent-browser uses full snapshot + clickRef so non-interactive diffs survive', async () => {
  const calls: Array<readonly string[]> = [];
  const FULL = '- heading "Demo" [level=1, ref=e1]\n- paragraph:\n  - StaticText "Ready"\n- button "Go" [ref=e2]\n';
  const DIFF = '- - StaticText "Ready"\n+ - StaticText "Updated-42"\n';
  const runner: AgentBrowserRunner = (_bin, args) => {
    calls.push(args);
    if (args.includes('diff')) return Promise.resolve({ code: 0, stdout: DIFF, stderr: '' });
    if (args.includes('snapshot')) return Promise.resolve({ code: 0, stdout: FULL, stderr: '' });
    return Promise.resolve({ code: 0, stdout: '✓ Done\n', stderr: '' });
  };
  let out = '';
  let err = '';
  const code = await runCli(['aria-click', '--driver', 'agent-browser', '--url', 'http://127.0.0.1:8790/', '--name', 'Go'], {
    out: (s) => { out += s; },
    err: (s) => { err += s; },
    makeDriver: () => Promise.resolve(createAgentBrowserDriver({ runner, session: 'full-diff' })),
    fetch: () => Promise.reject(new Error('unused')),
  });
  assert.equal(code, 0, err);
  assert.match(out, /Updated-42/);
  assert.ok(calls.some((c) => c.at(-1) === 'snapshot' && !c.includes('-i')), 'must baseline full snapshot');
  assert.ok(!calls.some((c) => c.includes('-i')), 'must click via clickRef without overwriting baseline with -i');
});
