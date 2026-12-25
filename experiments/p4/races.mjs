import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

if (!isMainThread) {
  parentPort.postMessage(scryptSync(workerData, 'proof', 32).toString('hex'));
} else {
  async function within(work, deadline) {
    let alarm;
    const start = performance.now();
    try {
      const result = await Promise.race([work, new Promise((_, reject) => {
        alarm = setTimeout(() => reject(new Error('premature deadline')), deadline);
      })]);
      assert.ok(performance.now() - start < deadline, 'clock jumped past the result');
      return result;
    } finally { clearTimeout(alarm); }
  }
  for (let i = 0; i < 20; i++) {
    if (process.argv[2] === 'hash') {
      const workerData = String(i);
      const worker = new Worker(new URL(import.meta.url), {workerData});
      const exit = once(worker, 'exit');
      const [result] = await within(once(worker, 'message'), 5000);
      assert.equal(result, scryptSync(workerData, 'proof', 32).toString('hex'));
      assert.deepEqual(await exit, [0]);
    } else {
      const {stdout, stderr} = await within(promisify(execFile)('/bin/sh',
        ['-c', 'sleep 0.05; exec /bin/echo ok']), 30000);
      assert.deepEqual([stdout, stderr], ['ok\n', '']);
    }
    console.log(process.argv[2], i + 1);
  }
  const start = performance.now();
  await new Promise(resolve => setTimeout(resolve, 3000));
  assert.ok(performance.now() - start >= 2998);
  console.log('resumed after 3000');
}
