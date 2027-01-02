// The two text rules of `siso audit`: cutting long output, and a first look for what must not be published. Tables of an input and what it
// must say; text is held as one character per byte, as the rules hold it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findSecrets, isRecord, parseJson } from '../packages/contract/contract.api.ts';
import { diet } from './audit/diet.core.ts';
import { isRandom, ossGate as gate, SHAPES } from './audit/oss-gate.core.ts';

type Pick = <T>(from: ArrayLike<T>) => T;
/** The same draws for the same seed. */
function picks(seed: number): Pick {
  let n = seed;
  return (from) => {
    n = n * 48271 % 2147483647;
    const got = from[n % from.length];
    assert.ok(got !== undefined);
    return got;
  };
}
const times = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));

// ---- diet_fast ----
const HEADER = { cap: '500', line: '0', exit: '0', handle: 'ab12', label: 'npm-test' };
const log = (body: string, more: Partial<typeof HEADER> = {}): string =>
  `siso.diet/1 ${Object.entries({ ...HEADER, ...more }).map(([k, v]) => `${k}=${v}`).join(' ')}\n${body}`;
const lines = (n: number): string => times(n, (i) => `line ${i + 1}\n`).join('');

test('diet_fast: short output, a failure and an unreadable question', () => {
  for (const whole of ['', 'a\nb', 'x'.repeat(500)]) assert.deepEqual(diet(log(whole)), { exit: 0, out: whole });
  assert.deepEqual(diet(log(lines(900), { exit: '1' })), { exit: 0, out: lines(900) });
  assert.deepEqual(diet(log(lines(99), { cap: '1000' })), { exit: 0, out: lines(99) });
  const heads = [{ cap: '1e3' }, { cap: '' }, { line: '1234567890' }, { exit: '-1' }, { handle: 'AB' }, { handle: '' }, { label: 'a/b' }, { label: 'a b=1' }];
  for (const bad of ['', log('').trimEnd(), `x${log('a')}`, ...heads.map((h) => log('a', h))]) assert.deepEqual(diet(bad), { exit: 2, out: '' }, bad);
});

test('diet_fast: the first lines, how to get the rest, the last lines', () => {
  const mark = (rest: string, size: string): string => `[siso-spill ab12 npm-test ${size}; ${rest}; exact bytes: siso-spill cat ab12]\n`;
  const all = lines(200), last = all.slice(all.indexOf('line 185\n'));
  const middle = mark('elided lines 39-184; More: siso-spill show ab12 --lines 39:119 | --grep PAT', '1,692 B 200 lines');
  assert.deepEqual(diet(log(all)), { exit: 0, out: lines(38) + middle + last });
  assert.equal(diet(log(all, { cap: '1' })).out, diet(log(all)).out, 'a cap below 500 is 500');
  assert.match(diet(log(all, { label: '' })).out, /\n\[siso-spill ab12 1,692 B 200 lines; /);
  assert.match(diet(log(lines(60) + '-'.repeat(200))).out, /elided lines 39-61; More: siso-spill show ab12 --lines 39:61 /, 'no more lines than there are');
  const flat = '0123456789'.repeat(200_000), bytes = mark('showing bytes 0-300; More: siso-spill cat ab12 --bytes 300:4300', '2,000,000 B 1 lines');
  assert.equal(diet(log(flat)).out, `${flat.slice(0, 300)}\n${bytes}`);
  // Long lines are cut, at a place where a character starts, and say how much is gone.
  const wide = `${'a'.repeat(400)}\nab\xc3\xa9\xc3\xa9\n${'\x80'.repeat(300)}`;
  assert.equal(diet(log(wide, { line: '3' })).out, `aaa[+397 B]\nab[+4 B]\n[+300 B]\n${mark('lines cut at 3 B', '708 B 3 lines')}`);
  assert.match(diet(log(wide, { line: '6' })).out, /\nab\xc3\xa9\xc3\xa9\n/, 'a line of exactly that width is whole');
});

// ---- oss_gate_fast ----
const ask = (text: string, ...terms: string[]): string => `siso.oss-gate/1 terms=${terms.length}\n${[...terms, text].join('\n')}`;
const PEM = ['-----BEGIN', 'RSA PRIVATE', 'KEY-----'].join(' ');
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
const token = (pick: Pick, n: number): string => times(n, () => pick(LETTERS)).join('');
const TOKEN = ['Zq8vN3kP1x', 'R7tY2wM5bC9dF4'].join('');
const found = (question: string): string[] => {
  const { exit, out } = gate(question), said = parseJson(out);
  assert.ok(isRecord(said) && Array.isArray(said['findings']) && said['tool'] === 'oss_gate_fast');
  assert.deepEqual([said['ok'], exit], said['findings'].length === 0 ? [true, 0] : [false, 1]);
  return said['findings'].map((f: unknown) => (isRecord(f) ? Object.values(f).join(' ') : ''));
};

test('oss_gate_fast: says where and what kind, never the value', () => {
  for (const [question, ...want] of [
    [ask('')], [ask('plain words\nand more', 'Osterdam')],
    [ask('one\nfor OSTER dam, now\noster_dam', 'Zed Co', 'Oster-Dam'), '2 private-term term#2', '3 private-term term#2'],
    [ask('Osterdams\nxOsterdam\nOster\nDam\nosterdam\xe9\n9osterdam', 'osterdam')],
    [ask('see zedco/zed.co', 'zed co', 'ZEDCO'), '1 private-term term#1', '1 private-term term#2'],
    [ask('zedzed zed', 'zed'), '1 private-term term#1'], [ask('ze zed_co zed', 'zed'), '1 private-term term#1'],
    [ask(`${PEM}\nPRIVATE KEY -----BEGIN\n-----BEGIN CERTIFICATE-----`), '1 private-key pem'],
    [ask(`a = "${TOKEN}";`), '1 high-entropy token(24)'], [ask(`x ghp_${'a1'.repeat(18)}`), '1 known-token github-token'],
    [ask(`x ghp_${'a1'.repeat(17)}b xghp_${'a1'.repeat(18)} getElementsByClassNameAndMore1 0123456789abcdef0123456789abcdef`)],
  ] as const) assert.deepEqual(found(question), want, question);
  const { out } = gate(ask(`${TOKEN} Osterdam\n`, 'osterdam'));
  assert.equal(out, '{"tool":"oss_gate_fast","ok":false,"bytes":34,"findings":[{"line":1,"rule":"private-term","tag":"term#1"},'
    + '{"line":1,"rule":"high-entropy","tag":"token(24)"}]}\n');
  for (const bad of ['', 'siso.oss-gate/1 terms=0', 'siso.oss-gate/1 terms=1\nzed', ask('x', '--'), ask('x', 'zed', ''), `x${ask('')}`]) {
    assert.deepEqual(gate(bad), { exit: 2, out: '' }, bad);
  }
});

test('oss_gate_fast: every kind of token of the full gate, and few that are none', () => {
  const pick = picks(7);
  for (const [starts, least, tag] of SHAPES) {
    const secret = `${starts}${token(pick, least)}`;
    assert.deepEqual(found(ask(`key: ${secret}`)), [`1 known-token ${tag}`], starts);
    assert.ok(!found(ask(secret.slice(0, -1))).includes(`1 known-token ${tag}`), `${starts} and one letter too few`);
    // The full gate wants capitals in an AWS key, and more than its start of a JWT or an OpenAI key.
    if (tag !== 'jwt' && tag !== 'openai-key') assert.equal(findSecrets(`key: ${tag === 'aws-access-key' ? secret.toUpperCase() : secret}`)[0]?.id, tag);
  }
  assert.ok(times(400, () => isRandom(token(pick, 32))).filter(Boolean).length > 380);
  const twenty = 'aB3dE6gH9jK2mN5pQ8sT';
  assert.ok(isRandom(twenty));
  assert.ok(isRandom(`${twenty.repeat(60).slice(0, 1024)}${'a'.repeat(9000)}`), 'the first 1024 characters decide');
  // Too short; the same three again and again; one kind of letter missing; no digit; three words in a row.
  const none = [twenty.slice(1), 'aB3'.repeat(9), twenty.toLowerCase(), twenty.toUpperCase(), twenty.replace(/\d/g, 'x'), 'abcdefghijKLMNOPQRST0123456789'];
  assert.deepEqual(none.filter(isRandom), []);
  for (const [name, size] of [['sha256-', 43], ['sha384-', 64], ['sha512-', 86]] as const) {
    const sum = token(pick, size);
    assert.deepEqual([name + sum, `${name}${sum}x`, sum].map(isRandom), [false, true, true], `${name} is a lockfile's checksum at its own length only`);
  }
});
