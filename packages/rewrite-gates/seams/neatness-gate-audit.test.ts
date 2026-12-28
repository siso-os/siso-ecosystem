// End-to-end CLI and narrowed-rule tests for capRatchet (`packages/rewrite-gates/seams/neatness-gate-audit.ts`).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { auditNeatnessDiff } from './neatness-gate-audit.ts';

const CLI = join(import.meta.dirname, 'neatness-gate-audit.ts');

function initRepo(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'cap-ratchet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test-user');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'shape-budget.json'), '{\n  "lineLength": 160,\n  "maxWarnings": 0\n}\n');
  writeFileSync(join(dir, 'src/app.ts'), 'export const answer = 42;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  return dir;
}

describe('cap-ratchet CLI and narrowed rules', () => {
  it('refuses a planted limit raise paired with a new suppression unless a named waiver reason is given', (t) => {
    const dir = initRepo(t);
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    writeFileSync(join(dir, 'shape-budget.json'), '{\n  "lineLength": 200,\n  "maxWarnings": 0\n}\n');
    writeFileSync(join(dir, 'src/app.ts'), '// @ts-ignore planted suppression\nexport const answer = 42;\n');
    git('add', '.');
    git('commit', '-qm', 'planted ratchet without waiver');

    const refused = spawnSync(process.execPath, [CLI, '--repo', dir, '--base', 'HEAD~1'], { encoding: 'utf8' });
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /seam9\.cap-ratchet/);
    assert.match(refused.stderr, /lineLength/);

    // Blank waiver reason must still be refused.
    git('commit', '--amend', '-qm', 'planted ratchet\n\nCap-Waiver: shape-budget.json:lineLength:   ');
    const blankWaiver = spawnSync(process.execPath, [CLI, '--repo', dir, '--base', 'HEAD~1'], { encoding: 'utf8' });
    assert.equal(blankWaiver.status, 1, blankWaiver.stdout + blankWaiver.stderr);

    // Explicit named waiver reason is accepted.
    git('commit', '--amend', '-qm', 'planted ratchet\n\nCap-Waiver: shape-budget.json:lineLength: planned formatter rollout');
    const waived = spawnSync(process.execPath, [CLI, '--repo', dir, '--base', 'HEAD~1'], { encoding: 'utf8' });
    assert.equal(waived.status, 0, waived.stdout + waived.stderr);
    assert.match(waived.stdout, /PASS cap-ratchet/);
  });

  it('ignores non-gate workflow concurrency keys and proof-costs timing tables (false positives from 300-PR audit)', () => {
    const harmless = auditNeatnessDiff([
      'diff --git a/.github/workflows/live-types.yml b/.github/workflows/live-types.yml',
      '--- a/.github/workflows/live-types.yml',
      '+++ b/.github/workflows/live-types.yml',
      '-      max-parallel: 1',
      '+      max-parallel: 2',
      'diff --git a/packages/truth/proof-costs.json b/packages/truth/proof-costs.json',
      '--- a/packages/truth/proof-costs.json',
      '+++ b/packages/truth/proof-costs.json',
      '-  "kit.ratchet-codemod": 2000,',
      '+  "kit.ratchet-codemod": 3400,',
      '-  "tools.shape-budget": 3000,',
      '+  "tools.shape-budget": 4900,',
      'diff --git a/src/retry.ts b/src/retry.ts',
      '--- a/src/retry.ts',
      '+++ b/src/retry.ts',
      '-const maxRetries = 2;',
      '+const maxRetries = 3;',
    ].join('\n'));
    assert.equal(harmless.ok, true);
    assert.equal(harmless.findings.length, 0);
  });

  it('fails closed (exit 2) when --base is missing', () => {
    const res = spawnSync(process.execPath, [CLI], { encoding: 'utf8' });
    assert.equal(res.status, 2);
  });
});
