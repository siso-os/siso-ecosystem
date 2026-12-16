// The engine is itself factory (FABLE-2 §6.7): its size is a ratchet, checked like any other wall.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = ['bin', 'lib'].flatMap((d) => readdirSync(join(pkg, d)).filter((f) => f.endsWith('.ts')).map((f) => join(pkg, d, f)));
const lines = (f: string): number => readFileSync(f, 'utf8').split('\n').filter((l, i, a) => i < a.length - 1 || l !== '').length;
const code = (f: string): number => readFileSync(f, 'utf8').split('\n').filter((l) => l.trim() && !l.trim().startsWith('//')).length;

describe('flywheel engine budget', () => {
  it('packages/flywheel stays <= 900 lines and siso-next-work <= 250, counting comments and blanks', () => {
    const total = source.reduce((n, f) => n + lines(f), 0);
    console.log(`flywheel: ${total} raw lines, ${source.reduce((n, f) => n + code(f), 0)} code lines; ${source.map((f) => `${f.slice(pkg.length + 1)}=${lines(f)}`).join(' ')}`);
    assert.ok(total <= 900, `flywheel is ${total} lines`);
    assert.ok(lines(join(pkg, 'bin/siso-next-work.ts')) <= 250);
  });
  it('zero runtime dependencies: every import is node:* or a relative .ts path; dev tools pinned exactly', () => {
    for (const f of source) for (const m of readFileSync(f, 'utf8').matchAll(/^import .* from '([^']+)';$/gm)) assert.match(m[1] ?? '', /^(node:|\.{1,2}\/.*\.ts$)/, `${f}: ${m[1]}`);
    const root = JSON.parse(readFileSync(join(pkg, '../../package.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(root['dependencies'], {}, 'no runtime dependencies');
    for (const [name, v] of Object.entries((root['devDependencies'] ?? {}) as Record<string, string>)) assert.match(v, /^\d+\.\d+\.\d+(-[\w.]+)?$/, `${name} is pinned exactly`);
  });
  it('no LLM, network or randomness in any accept path (gate, router, hash)', () => {
    for (const f of ['bin/siso-curator-gate.ts', 'bin/siso-next-work.ts', 'bin/siso-shipped-hash.ts']) {
      const src = readFileSync(join(pkg, f), 'utf8');
      assert.doesNotMatch(src, /\bfetch\(|node:https?|node:net|anthropic|openai|Math\.random/i, f);
    }
  });
});
