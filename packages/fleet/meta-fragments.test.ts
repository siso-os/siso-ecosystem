import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectMetaFragments, overlayPackageMeta } from './index.ts';

test('ten disjoint package fragments overlay a root seed identically in either order', t => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-meta-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = { exports: { './seed': './seed.ts' }, layers: {}, bin: {}, entries: ['seed.ts'] };
  for (let index = 9; index >= 0; index--) {
    const pkg = 'slice-' + index;
    const dir = join(root, 'packages', pkg);
    mkdirSync(dir, { recursive: true });
    const target = './packages/' + pkg + '/index.ts';
    writeFileSync(join(dir, 'pkg.meta.json'), JSON.stringify({
      exports: { ['./' + pkg]: target }, layer: 'engine', entries: [target], bin: { [pkg]: target },
    }));
  }
  const parts = collectMetaFragments(root);
  assert.equal(parts.length, 10);
  assert.equal(parts[0]?.pkg, 'slice-0');
  const forward = overlayPackageMeta(base, parts);
  assert.equal(JSON.stringify(forward), JSON.stringify(overlayPackageMeta(base, parts.toReversed())));
  assert.equal(forward.layers['packages/slice-8'], 'engine');
  assert.equal(forward.bin['slice-8'], './packages/slice-8/index.ts');
  assert.equal(Object.keys(forward.exports).length, 11);
  assert.equal(forward.entries.length, 11);
  assert.throws(() => overlayPackageMeta(base, [...parts, { pkg: 'dup', exports: { './slice-8': './other.ts' } }]), /duplicate exports/);
  assert.throws(() => overlayPackageMeta(base, [{ pkg: 'dup', exports: base.exports }]), /duplicate exports/);
});
