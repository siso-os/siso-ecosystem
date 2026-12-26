// Build from the two public source directories only. Execute each installed bin link from outside the package.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { isBuiltin, stripTypeScriptTypes } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const out = '/tmp/siso-public-packs';
const version = '0.1.0';

function directory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  assert.ok(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o022), 'expected a private staging directory');
}

function compile(stage, source) {
  const text = readFileSync(join(root, source), 'utf8');
  const js = stripTypeScriptTypes(text).replace(/(\bfrom\s+['"])([^'"]+)(['"])/g, (_, start, path, end) => {
    assert.ok(isBuiltin(path) || /^\.{1,2}\//.test(path), `unexpected import ${path}`);
    return start + path.replace(/\.ts$/, '.mjs') + end;
  });
  const file = source.replace(/\.ts$/, '.mjs');
  const dest = join(stage, file);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, js, { flag: 'wx' });
  return file;
}

function pack(name, slice) {
  const stage = join(out, name);
  directory(stage);
  // Rebuild only our generated package, leaving unrelated entries in /tmp alone.
  for (const file of ['bin', 'packages', 'package.json', 'LICENSE']) rmSync(join(stage, file), { force: true, recursive: true });
  const bin = compile(stage, `bin/${name}.ts`);
  chmodSync(join(stage, bin), 0o755);
  const src = `packages/${slice}`;
  const files = [bin];
  for (const file of readdirSync(join(root, src)).toSorted()) {
    if (/^[\w-]+\.ts$/.test(file)) files.push(compile(stage, join(src, file)));
  }
  copyFileSync(join(root, 'LICENSE'), join(stage, 'LICENSE'));
  const manifest = { name, version, type: 'module', license: 'MIT', engines: { node: '>=22.18' }, bin: { [name]: bin }, files };
  writeFileSync(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  const tarball = execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--offline'], { cwd: stage, encoding: 'utf8' }).trim();
  assert.equal(tarball, `${name}-${version}.tgz`);
  return { tarball: join(stage, tarball), manifest };
}

function smoke({ tarball, manifest }) {
  const { name } = manifest;
  const home = mkdtempSync('/tmp/public-cli-smoke-');
  try {
    const env = { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, TZ: 'UTC', GIT_CONFIG_NOSYSTEM: '1' };
    const cwd = join(home, 'repo'), cli = join(home, name);
    mkdirSync(cwd);
    execFileSync('tar', ['-xzf', tarball], { cwd: home, env });
    const pkg = join(home, 'package');
    assert.equal(readFileSync(join(pkg, 'package.json'), 'utf8'), JSON.stringify(manifest, null, 2) + '\n');
    assert.equal(manifest.dependencies, undefined);
    assert.match(readFileSync(join(pkg, 'LICENSE'), 'utf8'), /MIT License/);
    symlinkSync(join(pkg, manifest.bin[name]), cli);
    const run = (cmd, ...args) => execFileSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: 15_000 });
    if (name === 'siso-cache-lint') {
      writeFileSync(join(cwd, 'AGENTS.md'), 'Stable.\n');
      const text = run(cli, '--cost-report');
      assert.match(text, /^siso-cache-lint: ok, .*no finding\nboot prefix: AGENTS\.md \(8 B\)/);
      assert.match(text, /claude-fable-5-2/);
      return text.trimEnd();
    }
    run('git', 'init', '-q');
    for (const value of [41, 42]) {
      writeFileSync(join(cwd, 'value.mjs'), `export default ${value};\n`);
      if (value === 42) {
        writeFileSync(join(cwd, 'answer.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict';\n"
          + "import value from './value.mjs'; test('answer', () => assert.equal(value, 42));\n");
      }
      run('git', 'add', '.');
      run('git', '-c', 'user.name=fixture', '-c', 'user.email=fixture', 'commit', '-qm', 'fixture');
    }
    const text = run(cli, '--test', 'node --test answer.mjs', '--test-file', 'answer.mjs');
    assert.match(text, /^Before ❌ 1 failed — answer\nAfter  ✅ 1 passed\nReproduce: npx siso-prove-fix .*--test-file "answer.mjs"\n$/);
    assert.equal(run('git', 'status', '--porcelain'), '');
    return text.trimEnd();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

directory(out);
for (const [name, slice] of [['siso-cache-lint', 'cachelint'], ['siso-prove-fix', 'prove-fix']]) {
  const built = pack(name, slice);
  process.stdout.write(`${built.tarball}\n${smoke(built)}\n`);
}
