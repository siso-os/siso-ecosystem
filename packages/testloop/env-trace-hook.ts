// Each Node process appends one sorted set. The parent unions all processes, including the test runner.
import { appendFileSync } from 'node:fs';

const file = process.env['SISO_ENV_TRACE_FILE'];
if (file) {
  const names = new Set<string>();
  let enumerated = false;
  const observe = (key: PropertyKey): void => { if (typeof key === 'string') names.add(key); };
  process.env = new Proxy(process.env, {
    get(target, key) { observe(key); return Reflect.get(target, key); },
    has(target, key) { observe(key); return Reflect.has(target, key); },
    ownKeys(target) {
      enumerated = true;
      const keys = Reflect.ownKeys(target);
      for (const key of keys) observe(key);
      return keys;
    },
    getOwnPropertyDescriptor(target, key) { observe(key); return Reflect.getOwnPropertyDescriptor(target, key); },
  });
  process.on('exit', () => {
    if (enumerated) appendFileSync(file + '.enumerated', '', { mode: 0o600 });
    appendFileSync(file, JSON.stringify([...names].toSorted()) + '\n', { mode: 0o600 });
  });
}
