// siso screen-bless: approve screenshots by name and reason, and check that every one on disk is still approved.
//   check   --dir SHOTS --ledger FILE
//   approve --dir SHOTS --ledger FILE --by NAME --why TEXT [--review HASH] [file.png ...]   (no files named: all of them)
// The ledger records who said yes; it does not prove it. Commit it, so a review sees each approval.
// Exit 0 approved, 1 refused or unapproved, 2 nothing to judge.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { parseJson } from '../../contract/contract.api.ts';
import { approve, checkApprovals, readApprovals, type Shot } from '../screen-bless.ts';

function run(argv: readonly string[]): number {
  const { values, positionals } = parseArgs({
    args: [...argv], allowPositionals: true,
    options: { dir: { type: 'string' }, ledger: { type: 'string' }, by: { type: 'string' }, why: { type: 'string' },
      review: { type: 'string', multiple: true } },
  });
  const [verb, ...named] = positionals;
  if ((verb !== 'check' && verb !== 'approve') || values.dir === undefined || values.ledger === undefined) {
    process.stderr.write('usage: siso screen-bless check|approve --dir SHOTS --ledger FILE [--by NAME --why TEXT] [--review HASH] [file.png ...]\n');
    return 2;
  }
  const dir = resolve(values.dir);
  const found = existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: 'utf8' }) : [];
  const shots: Shot[] = found.filter((f) => f.endsWith('.png')).map((f) => f.split(sep).join('/')).toSorted()
    .map((file) => ({ file, bytes: readFileSync(join(dir, file)) }));
  const approvals = readApprovals(existsSync(values.ledger) ? parseJson(readFileSync(values.ledger, 'utf8')) : null);
  if (existsSync(values.ledger) && approvals.length === 0) {
    process.stderr.write('screen-bless: existing ledger contains no approvals\n');
    return 2;
  }
  if (shots.length === 0 && (verb === 'approve' || approvals.length === 0)) {
    process.stdout.write(`NOT MEASURED: no screenshot under ${dir}\n`);
    return 2;
  }
  if (verb === 'check') {
    const problems = checkApprovals(shots, approvals);
    for (const p of problems) process.stdout.write(`${p}\n`);
    process.stdout.write(`screen-bless: ${shots.length} screenshots, ${problems.length} problems\n`);
    return problems.length === 0 ? 0 : 1;
  }
  const picked = named.length === 0 ? shots : shots.filter((s) => named.includes(s.file));
  const missing = named.filter((n) => !shots.some((s) => s.file === n));
  const result = missing.length > 0
    ? { approvals, refused: missing.map((m) => `${m}: no such screenshot`) }
    : approve(picked, approvals, { by: values.by ?? '', why: values.why ?? '' }, { reviewed: values.review ?? [] });
  if (result.refused.length > 0) {
    for (const r of result.refused) process.stdout.write(`REFUSED ${r}\n`);
    return 1;
  }
  writeFileSync(values.ledger, `${JSON.stringify({ approvals: result.approvals }, null, 2)}\n`);
  process.stdout.write(`screen-bless: approved ${picked.length} screenshots\n`);
  return 0;
}

process.exitCode = run(process.argv.slice(2));
