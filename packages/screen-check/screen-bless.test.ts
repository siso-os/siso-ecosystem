import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { encodePng } from '../ui-verify/index.ts';
import { approve, checkApprovals, readApprovals, type Shot } from './screen-bless.ts';

const made: string[] = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const png = (inked: boolean, shade = 0): Uint8Array => {
  const data = new Uint8Array(40 * 40 * 4).fill(255);
  if (inked) for (let i = 0; i < 400 * 4; i += 4) data.set([shade, shade, shade, 255], i);
  return encodePng({ width: 40, height: 40, data });
};

function folder() {
  const root = mkdtempSync(join(tmpdir(), 'screen-bless-'));
  made.push(root);
  const ledger = join(root, 'approved.json');
  const run = (verb: string, ...extra: readonly string[]) => {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, 'bin/run-screen-bless.ts'), verb, '--dir', root, '--ledger', ledger, ...extra],
      { encoding: 'utf8' });
    return { code: r.status, out: r.stdout };
  };
  const put = (name: string, bytes: Uint8Array): void => { writeFileSync(join(root, name), bytes); };
  return { run, put };
}

const SIGNED = ['--by', 'sam', '--why', 'the new order list, checked on a phone'];

test('approved screenshots check clean, and a changed one does not', () => {
  const { run, put } = folder();
  assert.equal(run('check').code, 2);
  put('home.png', png(true));
  assert.equal(run('check').code, 1);
  assert.equal(run('approve', ...SIGNED).code, 0);
  assert.equal(run('check').code, 0);
  put('home.png', png(true, 90));
  const changed = run('check');
  assert.equal(changed.code, 1);
  assert.match(changed.out, /home\.png: changed since sam approved it/);
});

test('a blank screenshot is never approved, and neither is one with no real reason', () => {
  const { run, put } = folder();
  put('home.png', png(true));
  put('blank.png', png(false));
  const refused = run('approve', ...SIGNED);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /REFUSED blank\.png: blank/);
  assert.match(run('check').out, /home\.png: nobody approved it/); // all or nothing
  assert.equal(run('approve', '--by', 'sam', '--why', 'ok', 'home.png').code, 1);
  assert.equal(run('approve', '--by', 'pending', '--why', 'the new order list, checked', 'home.png').code, 1);
});

const WHO = { by: 'sam', why: 'the new order list, checked on a phone' };

test('paired PNG + ARIA bless-guard verifies both hashes and catches silent ARIA regressions', () => {
  const pngBytes = Buffer.from(png(true));
  const ariaV1 = '- main:\n  - heading "Orders" [level=1]\n  - button "Save"\n';
  const ariaV2 = '- main:\n  - heading "Orders" [level=1]\n  - button "Delete"\n';

  const shotV1: Shot = { file: 'home.png', bytes: pngBytes, ariaPath: 'home.aria.yaml', ariaBytes: Buffer.from(ariaV1) };
  const blessed = approve([shotV1], [], WHO);
  assert.deepEqual(blessed.refused, []);
  assert.equal(blessed.approvals.length, 1);
  assert.equal(blessed.approvals[0]?.ariaPath, 'home.aria.yaml');
  assert.match(blessed.approvals[0]?.ariaSha256 ?? '', /^[0-9a-f]{64}$/);

  // Round-trip through ledger JSON and verify clean pass when both PNG and ARIA match.
  const loaded = readApprovals({ approvals: blessed.approvals });
  assert.deepEqual(checkApprovals([shotV1], loaded), []);

  // Mutating ARIA snapshot while keeping PNG identical is caught.
  const mutatedAria: Shot = { ...shotV1, ariaBytes: Buffer.from(ariaV2) };
  const ariaDrift = checkApprovals([mutatedAria], loaded);
  assert.equal(ariaDrift.length, 1);
  assert.match(ariaDrift[0] ?? '', /home\.png: ARIA snapshot changed since sam approved it/);

  // Omitting ARIA snapshot when the ledger blessed a paired entry is caught.
  const missingAria = checkApprovals([{ file: 'home.png', bytes: pngBytes }], loaded);
  assert.equal(missingAria.length, 1);
  assert.match(missingAria[0] ?? '', /home\.png: approved with ARIA snapshot \(home\.aria\.yaml\) but ARIA snapshot is missing/);

  // Changing ariaPath breaks bijection even if bytes match.
  const movedAria = checkApprovals([{ ...shotV1, ariaPath: 'other.aria.yaml' }], loaded);
  assert.equal(movedAria.length, 1);
  assert.match(movedAria[0] ?? '', /home\.png: ARIA path changed \(home\.aria\.yaml -> other\.aria\.yaml\)/);
});

test('paired ARIA guard rejects blank/duplicate ARIA snapshots and stays compatible with PNG-only ledgers', () => {
  const pngBytes = Buffer.from(png(true));
  const pngOnlyShot: Shot = { file: 'home.png', bytes: pngBytes };
  const pngOnly = approve([pngOnlyShot], [], WHO);
  assert.deepEqual(pngOnly.refused, []);
  assert.equal(pngOnly.approvals[0]?.ariaPath, undefined);
  assert.equal(pngOnly.approvals[0]?.ariaSha256, undefined);
  assert.deepEqual(checkApprovals([pngOnlyShot], readApprovals({ approvals: pngOnly.approvals })), []);

  // Supplying ARIA against a PNG-only ledger fails until ARIA is approved too.
  const unblessedAria = checkApprovals(
    [{ file: 'home.png', bytes: pngBytes, ariaPath: 'home.aria.yaml', ariaBytes: '- main' }],
    pngOnly.approvals,
  );
  assert.equal(unblessedAria.length, 1);
  assert.match(unblessedAria[0] ?? '', /ARIA snapshot is not approved/);

  // Blank ARIA snapshot is refused on approve.
  const blankAria = approve([{ file: 'home.png', bytes: pngBytes, ariaPath: 'home.aria.yaml', ariaBytes: '   \n' }], [], WHO);
  assert.match(blankAria.refused[0] ?? '', /home\.png: blank ARIA snapshot/);

  // Duplicate ariaPath across two distinct screenshots is refused.
  const dup = approve(
    [
      { file: 'a.png', bytes: pngBytes, ariaPath: 'shared.aria.yaml', ariaBytes: '- heading "A"' },
      { file: 'b.png', bytes: pngBytes, ariaPath: 'shared.aria.yaml', ariaBytes: '- heading "B"' },
    ],
    [],
    WHO,
  );
  assert.match(dup.refused[0] ?? '', /duplicate ARIA path/);

  // Optional requireAria mode rejects PNG-only shots.
  const reqApprove = approve([pngOnlyShot], [], WHO, { requireAria: true });
  assert.match(reqApprove.refused[0] ?? '', /home\.png: ARIA snapshot is required/);
  const reqCheck = checkApprovals([pngOnlyShot], pngOnly.approvals, { requireAria: true });
  assert.match(reqCheck[0] ?? '', /home\.png: ARIA snapshot is required/);
});

test('a replacement needs the reviewed transition, even with a signed reason', () => {
  const { run, put } = folder();
  put('card.png', png(true));
  assert.equal(run('approve', ...SIGNED).code, 0);
  put('card.png', png(true, 10));
  const review = (): string => /review ([0-9a-f]{64})/.exec(run('check').out)?.[1] ?? '';
  const first = review();
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(run('approve', ...SIGNED).code, 1);
  put('card.png', png(true, 20));
  assert.equal(run('approve', ...SIGNED, '--review', first).code, 1);
  assert.equal(run('approve', ...SIGNED, '--review', review()).code, 0);
  assert.equal(run('check').code, 0);
  put('card.png', png(true, 10));
  assert.equal(run('approve', ...SIGNED, '--review', first).code, 1);
});
