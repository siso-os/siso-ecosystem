// Pack self-test: the OSS leak scanner catches every planted leak class, stays quiet on clean text, and then reports
// zero findings over this whole folder (scanner, tests, docs and manifest included). It also holds the pack to its own
// code rules: every .ts <= 250 lines, the handoff <= 200 lines, no escape hatches, and a manifest that matches the code.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import * as pack from './index.ts';
import { listFiles } from './fs-walk.ts';
import { DENYLIST_SHA256, scanDirectory, scanText, sha256, tokens } from './oss-leak-scan.ts';
import { isRecord } from './types.ts';
import { codes, tempTree } from './test-util.ts';

const HERE = import.meta.dirname;
const dot = '.';
const at = '@';

const sl = '/';
const gh = 'gh';
const privTail = 'ATE KEY';
const planted = tempTree({
  'paths.txt': `cd ${['', 'Users', 'someone', 'repo'].join('/')}\nlog=${['', 'home', 'ci-runner', 'x'].join('/')}\n`,
  'mail.txt': `owner: dev${at}corp${dot}io\n`,
  'url.txt': `fetch("https:/${sl}api${dot}vendor${dot}com/v1")\n`,
  'ip.txt': `host=10${dot}20.30.40\n`,
  'token.txt': `const t = "${gh}p_${'A'.repeat(36)}";\n`,
  'key.txt': `${'-'.repeat(5)}BEGIN RSA PRIV${privTail}${'-'.repeat(5)}\n`,
  'jwt.txt': `eyJ${'a'.repeat(12)}${dot}eyJ${'b'.repeat(12)}${dot}${'c'.repeat(12)}\n`,
  'assign.txt': `api_key = "${'abc123'.repeat(4)}"\n`,
  'acmewidgets-notes.md': 'nothing to see\n',
  'brand.md': 'Built for ACMEWIDGETS (acmewidgets).\n',
});
after(() => planted.cleanup());

describe('oss-leak-scan', () => {
  test('catches every planted leak class', () => {
    const r = scanDirectory(planted.dir, { extraDenylist: [sha256('acmewidgets')] });
    assert.equal(r.ok, false);
    const bySubject = (prefix: string): string[] => r.findings.filter((f) => f.subject.startsWith(prefix)).map((f) => f.code).toSorted();
    assert.deepEqual(bySubject('paths.txt'), ['PERSONAL_PATH', 'PERSONAL_PATH']);
    assert.deepEqual(bySubject('mail.txt'), ['DOMAIN', 'EMAIL']);
    assert.deepEqual(bySubject('url.txt'), ['DOMAIN', 'URL']);
    assert.deepEqual(bySubject('ip.txt'), ['IPV4']);
    assert.deepEqual(bySubject('token.txt'), ['SECRET_TOKEN']);
    assert.deepEqual(bySubject('key.txt'), ['SECRET_PRIVATE_KEY']);
    assert.deepEqual(bySubject('jwt.txt'), ['SECRET_JWT']);
    assert.deepEqual(bySubject('assign.txt'), ['SECRET_ASSIGNMENT']);
    assert.deepEqual(bySubject('(name) acmewidgets-notes.md'), ['DENYLISTED_NAME']);
    assert.deepEqual(bySubject('brand.md'), ['DENYLISTED_NAME']);
  });

  test('findings never echo the leaked value', () => {
    const secret = `${gh}p_${'Z'.repeat(36)}`;
    const found = scanText('x', `t = "${secret}"`);
    assert.equal(found.length, 1);
    assert.ok(found.every((f) => !f.message.includes(secret)));
  });

  test('stays quiet on reserved hosts, loopback, versions and ordinary code', () => {
    const clean = [
      'see https://api.example.com/docs and wss://box.test/feed and http://localhost:8080',
      'bind 127.0.0.1 or 0.0.0.0, doc range 192.0.2.10, version 1.8.0',
      'process.stdio; kit.lock; node:fs; obj.method(); a@b',
      "const token = readEnv('TOKEN_NAME');",
    ].join('\n');
    assert.deepEqual(scanText('clean', clean), []);
  });

  test('tokenizer folds case, camelCase and diacritics', () => {
    assert.deepEqual(tokens('AcmeWidgets acme_widgets Crème'), ['acme', 'widgets', 'acme', 'widgets', 'creme']);
  });

  test('denylist ships as unique SHA-256 digests only', () => {
    assert.ok(DENYLIST_SHA256.length >= 20);
    assert.equal(new Set(DENYLIST_SHA256).size, DENYLIST_SHA256.length);
    assert.ok(DENYLIST_SHA256.every((h) => /^[0-9a-f]{64}$/.test(h)));
  });

  test('SELF-TEST: zero leaks across every file in this pack', () => {
    const r = scanDirectory(HERE);
    assert.deepEqual(r.findings, []);
    assert.ok((r.stats['files'] ?? 0) >= 18);
  });
});

const skipWords = ['sk', 'ip', 'to', 'do', 'on', 'ly'];
const timerWords = ['Time', 'Inter'];
const tsWords = ['ign', 'nocheck', 'expect-error'];
const CODE_HATCHES: readonly { readonly name: string; readonly pattern: RegExp }[] = [
  { name: 'any', pattern: new RegExp(String.raw`(?::|<|\bas)\s*any\b`) },
  { name: 'cast', pattern: new RegExp(String.raw`\bas\s+(?!const\b)[A-Z{\[]|\bas\s+const\b`) },
  { name: 'non-null', pattern: new RegExp(String.raw`[\w)\]]!(?=[.\[(;,)\s])`) },
  { name: 'skip', pattern: new RegExp(String.raw`\.(?:${skipWords[0]}${skipWords[1]}|${skipWords[2]}${skipWords[3]}|${skipWords[4]}${skipWords[5]})\s*\(`) },
  { name: 'sleep', pattern: new RegExp(`set${timerWords[0]}out|set${timerWords[1]}val`) },
  { name: 'ts-escape', pattern: new RegExp(`@ts-(?:${tsWords[0]}ore|${tsWords[1]}|${tsWords[2]})`) },
];

describe('pack hygiene', () => {
  const tsFiles = listFiles(HERE, { extensions: ['.ts'] });

  test('every .ts file is <= 250 lines and free of escape hatches', () => {
    assert.ok(tsFiles.length >= 14);
    for (const rel of tsFiles) {
      const lines = readFileSync(join(HERE, rel), 'utf8').split('\n');
      assert.ok(lines.length <= 250, `${rel} has ${lines.length} lines`);
      for (const [i, line] of lines.entries()) {
        if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) continue;
        const code = line.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '""');
        for (const h of CODE_HATCHES) assert.equal(h.pattern.test(code), false, `${rel}:${i + 1} uses ${h.name}`);
      }
    }
  });

  test('the handoff stays <= 200 lines', () => {
    const lines = readFileSync(join(HERE, 'BEDROCK-V180-HANDOFF.md'), 'utf8').split('\n');
    assert.ok(lines.length <= 200, `handoff has ${lines.length} lines`);
  });

  test('manifest names real files, real exports and the five gates', () => {
    const manifest: unknown = JSON.parse(readFileSync(join(HERE, 'BEDROCK-V180-MANIFEST.json'), 'utf8'));
    assert.ok(isRecord(manifest));
    assert.equal(manifest['license'], 'MIT');
    assert.equal(manifest['targetVersion'], '1.8.0');
    const modules = manifest['modules'];
    assert.ok(Array.isArray(modules));
    assert.equal(modules.filter((m: unknown) => isRecord(m) && m['kind'] === 'gate').length, 5);
    const exported = new Set(Object.keys(pack));
    for (const m of modules) {
      assert.ok(isRecord(m));
      const file = m['file'];
      const entry = m['entry'];
      assert.ok(typeof file === 'string' && tsFiles.includes(file), `manifest file ${String(file)} exists`);
      assert.ok(typeof entry === 'string' && exported.has(entry), `entry ${String(entry)} is exported by index.ts`);
      assert.ok(typeof m['test'] === 'string' && tsFiles.includes(m['test']), `test for ${file}`);
    }
  });

  test('barrel exports every gate entrypoint as a function', () => {
    const entries = [pack.checkReachability, pack.verifyLedger, pack.checkConnection, pack.checkCoverage, pack.checkDrift, pack.scanDirectory];
    assert.ok(entries.every((fn) => typeof fn === 'function'));
  });

  test('codes helper sorts finding codes', () => {
    const r = pack.report('t', [pack.finding('t', 'B', 'soft', 's', 'm'), pack.finding('t', 'A', 'hard', 's', 'm')], {});
    assert.deepEqual(codes(r), ['A', 'B']);
    assert.equal(r.ok, false);
    assert.match(pack.formatReport(r), /^FAIL t \(2 finding\(s\)\)\n {2}HARD A s: m\n {2}SOFT B s: m$/);
  });
});
