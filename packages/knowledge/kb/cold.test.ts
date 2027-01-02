// Direct tests for packages/knowledge/kb/cold.ts covering candidates, landmines, archivedDoNotBuildOn, and field extraction.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { loadExternalCorpus } from './cold.ts';

const REPO_CORPUS = resolve(import.meta.dirname, '../../../corpus');

describe('loadExternalCorpus: candidates, landmines, archivedDoNotBuildOn', () => {
  it('indexes atoms, candidates, landmines, and string archivedDoNotBuildOn with exact why fields', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'siso-kb-cold-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'infra'), { recursive: true });
    writeFileSync(join(dir, 'corpus-index.json'), JSON.stringify({ entries: [{ path: 'infra/s.json' }] }));
    writeFileSync(join(dir, 'infra/s.json'), JSON.stringify({
      atoms: [{ id: 'A1', mechanism: 'isolate reuse' }, { id: 'A2', question: 'shadow stack?' },
        { id: 'A3', claim: 'read it back' }, { id: 'A4', thesis: 'original thesis', claim: 'later claim' }],
      candidates: [
        { id: 'c-steal', name: 'Steal', status: 'CANDIDATE', steal: 'zero-copy VFS' },
        { id: 'c-note', name: 'Note', status: 'RADAR', note: 'SPDX fence' },
        { id: 'c-reason', name: 'Reason', reason: 'radar reason' },
        { id: 'c-detail', name: 'Detail', detail: 'isolation detail' },
        { id: 'c-trap', name: 'Trap', trap: 'per-id billing trap' },
        { id: 'c-floor', name: 'Floor', physicsFloor: '3 ms boot' },
      ],
      landmines: [{ id: 'lm-1', rule: 'PROCESS-only for AGPL', items: ['lightpanda AGPL-3.0'] }],
      archivedDoNotBuildOn: ['daytonaio/daytona (archived 2026-06)', `long/pkg ${'x'.repeat(210)}`, '   ', 42],
    }));

    const rows = loadExternalCorpus(dir);
    const byRef = new Map(rows.map((r) => [r.ref, r]));
    const checks = [
      ['A1', 'isolate reuse'], ['A2', 'shadow stack?'], ['A3', 'read it back'], ['A4', 'original thesis'],
      ['c-steal', 'zero-copy VFS'], ['c-note', 'SPDX fence'], ['c-reason', 'radar reason'],
      ['c-detail', 'isolation detail'], ['c-trap', 'per-id billing trap'], ['c-floor', '3 ms boot'],
      ['lm-1', 'PROCESS-only for AGPL'],
    ] as const;
    for (const [id, want] of checks) {
      assert.equal(byRef.get(`corpus:infra/s.json#${id}`)?.why, want, id);
    }
    const dead = byRef.get('corpus:infra/s.json#daytonaio/daytona');
    assert.equal(dead?.section, 'dead');
    assert.equal(dead?.status, 'ARCHIVED');
    assert.equal(dead?.title, 'daytonaio/daytona (archived 2026-06)');
    assert.equal(byRef.get('corpus:infra/s.json#long/pkg')?.why.length, 200);
    assert.equal(rows.filter((r) => r.section === 'dead').length, 2);
  });

  it('indexes live oss-physics-breakers.json candidates, landmines, and tombstones', () => {
    const rows = loadExternalCorpus(REPO_CORPUS);
    const refs = new Set(rows.map((r) => r.ref));
    const ids = [
      'workerd-dynamic-loader', 'cloudflare-agents-codemode', 'pithings-unkernel-wasm-linux',
      'kyushu-wasm-sandbox', 'cncf-spin-wasmcp', 'node-caged-pointer-compression',
      'agent-compute-license-and-billing-traps',
    ];
    for (const id of ids) {
      assert.ok(refs.has(`corpus:infra/oss-physics-breakers.json#${id}`), id);
    }
    assert.equal(rows.find((r) => r.ref === 'corpus:infra/oss-physics-breakers.json#daytonaio/daytona')?.section, 'dead');
    assert.ok(refs.has('corpus:strata/13-agent-compute-and-context-physics.json#S13-014'));
  });

  it('titles a record by its title, then its id, and takes the reason from another field', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'siso-cold-'));
    t.after(() => { rmSync(dir, { recursive: true, force: true }); });
    writeFileSync(join(dir, 'corpus-index.json'), JSON.stringify({ entries: [{ path: 'pillars.json' }] }));
    writeFileSync(join(dir, 'pillars.json'), JSON.stringify({
      pillars: [{ id: 'P-1', title: 'Feed birds first', name: 'birds', principle: 'Hungry birds stop the queue' }, { id: 'P-2', note: 'No title here' }],
    }));
    assert.deepEqual(loadExternalCorpus(dir).map((r) => [r.title, r.why]), [['Feed birds first', 'Hungry birds stop the queue'], ['P-2', 'No title here']]);
  });
});
