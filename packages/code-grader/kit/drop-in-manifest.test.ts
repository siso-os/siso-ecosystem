// Proves DROP-IN-MANIFEST.json is complete and honest: every source exists, every shipped file is mapped once, all
// destinations land in packages/code-grader/, the shim forwards to the package bin, and the counts match the code.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import { isRecord } from './index.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const parsed: unknown = JSON.parse(readFileSync(join(root, 'DROP-IN-MANIFEST.json'), 'utf8'));

function allFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? allFiles(join(dir, e.name)) : [relative(root, join(dir, e.name)).split(sep).join('/')]);
}

describe('DROP-IN-MANIFEST.json', () => {
  assert.ok(isRecord(parsed));
  const files = Array.isArray(parsed['files']) ? parsed['files'].filter(isRecord) : [];
  const pairs = files.map((f) => ({ source: String(f['source']), destination: String(f['destination']) }));

  test('is MIT and maps every source that exists exactly once', () => {
    assert.equal(parsed['license'], 'MIT');
    for (const p of pairs) assert.ok(existsSync(join(root, p.source)), p.source);
    assert.equal(new Set(pairs.map((p) => p.source)).size, pairs.length);
    assert.equal(new Set(pairs.map((p) => p.destination)).size, pairs.length);
  });

  test('every shipped file is mapped (only the manifest, its test and the self-run gates config are exempt)', () => {
    const mapped = new Set(pairs.map((p) => p.source));
    const exempt = new Set(['DROP-IN-MANIFEST.json', 'kit/drop-in-manifest.test.ts', 'gates.config.json', 'no-app.txt']);
    assert.deepEqual(allFiles(root).filter((f) => !mapped.has(f) && !exempt.has(f)), []);
  });

  test('destinations keep the layout under packages/code-grader/, and the root shim forwards to its bin', () => {
    assert.deepEqual(pairs.filter((p) => p.destination !== `packages/code-grader/${p.source}`), []);
    const shims = Array.isArray(parsed['shims']) ? parsed['shims'].filter(isRecord) : [];
    assert.equal(shims.length, 1);
    assert.equal(shims[0]?.['destination'], 'bin/siso-grade.ts');
    assert.match(String(shims[0]?.['content']), /from '\.\.\/packages\/code-grader\/index\.ts'/);
  });

  test('counts match the code', () => {
    const counts = isRecord(parsed['counts']) ? parsed['counts'] : {};
    const signalFiles = readdirSync(join(root, 'signals')).filter((f) => /^layer\d.*\.ts$/.test(f) && !f.endsWith('.test.ts'));
    const defs = signalFiles.map((f) => (readFileSync(join(root, 'signals', f), 'utf8').match(/^ {2}def\(\d, \d+, /gm) ?? []).length);
    assert.equal(counts['signals'], defs.reduce((a, b) => a + b, 0));
    assert.equal(counts['signals'], 100);
  });
});
