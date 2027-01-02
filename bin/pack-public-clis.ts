// Follow static ESM imports from each public entry. Never ship workspace-only modules or execute TypeScript in node_modules.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { isBuiltin, stripTypeScriptTypes } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { reactRuntime } from '../packs/ui-bank/packages/cli/index.ts';
import { isList, isRecord, parseJson } from '../packs/ui-bank/packages/contract/index.ts';

const root = resolve(import.meta.dirname, '..');
const out = '/tmp/siso-public-packs';
const version = '0.1.0';
const repository = { type: 'git', url: 'https://github.com/siso-os/siso-ecosystem.git' };
const META = {
  'siso-prove-fix': {
    description: 'Prove a bug fix actually fixes the bug: fail on base, pass on head, reject vacuous runs.',
    usage: 'npx siso-prove-fix --base HEAD~1 --test "node --test fix.test.mjs" --test-file fix.test.mjs',
  },
  'siso-cache-lint': {
    description: 'Catch dates, random values and unsorted keys breaking LLM prompt caching before you pay for them.',
    usage: 'npx siso-cache-lint --cost-report',
  },
  'siso-ui': {
    description: 'Export editable React and HTML business screens across 137 looks and validate UI accessibility.',
    usage: 'npx siso-ui add agency-ops --look stripe',
  },
  'siso-ui-check': {
    description: 'Deterministic accessibility and UI craft linter for HTML, React, Vue and Svelte source files.',
    usage: 'npx siso-ui-check src',
  },
  'siso-ci': {
    description: 'Fast CI for any repository: set it up, run it, skip untouched jobs, shard, check a machine and shrink a failed log to 4 KiB.',
    usage: 'npx siso-ci init --dry-run',
  },
  'siso-ci-bench': {
    description: 'Score a CI setup from 0 to 100 and list its smells, queue waits and tests that assert nothing.',
    usage: 'npx siso-ci-bench --repo . --with-actions',
  },
} as const;

type CliName = keyof typeof META;
/** Tools whose public part is smaller than the one in this repository. */
const PUBLIC_ENTRY: Partial<Record<CliName, string>> = { 'siso-cache-lint': 'packages/bench/cachelint/public.ts', 'siso-ci': 'packages/ci/public.api.ts' };
interface Manifest {
  readonly name: CliName;
  readonly version: string;
  readonly description: string;
  readonly type: 'module';
  readonly license: 'MIT';
  readonly homepage: string;
  readonly repository: typeof repository;
  readonly engines: { readonly node: string };
  readonly bin: Record<string, string>;
  readonly files: readonly string[];
  readonly dependencies?: Record<string, string>;
}

function directory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  assert.ok(stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o022), 'expected a private staging directory');
}

function moduleSpecifier(statement: ts.Statement): ts.StringLiteral | null {
  if ((ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
    return statement.moduleSpecifier;
  }
  return null;
}

function pack(name: CliName, entry: string): { tarball: string; manifest: Manifest } {
  const source = name.startsWith('siso-ui') ? join(root, 'packs/ui-bank') : root;
  const stage = join(out, name);
  directory(stage);
  for (const file of ['bin', 'packages', 'examples', 'package.json', 'README.md', 'LICENSE', 'NOTICE']) {
    rmSync(join(stage, file), { force: true, recursive: true });
  }
  const files = new Set<string>();
  const output = (path: string): string => path.replace(/\.ts$/, '.mjs');
  function compile(path: string): void {
    const file = output(path);
    assert.match(file, /^(?:bin|packages|examples)\/[\w./-]+\.(?:mjs|json)$/);
    if (files.has(file)) return;
    files.add(file);
    const dest = join(stage, file);
    mkdirSync(dirname(dest), { recursive: true });
    // These are editable templates for the user's project, never imported as code by the CLI.
    if (path === 'packages/cli/react-runtime.ts') {
      writeFileSync(dest, `export function reactRuntime() { return ${JSON.stringify(reactRuntime())}; }\n`);
      return;
    }
    if (path.endsWith('.json')) {
      copyFileSync(join(source, path), dest);
      return;
    }
    let js = stripTypeScriptTypes(readFileSync(join(source, path), 'utf8'));
    // Resolve actual module specifiers, leaving generated JSX and its example imports untouched.
    const ast = ts.createSourceFile(file, js, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    for (const statement of ast.statements.toReversed()) {
      const spec = moduleSpecifier(statement);
      if (!spec || isBuiltin(spec.text)) continue;
      assert.match(spec.text, /^\.{1,2}\//);
      compile(join(dirname(path), spec.text));
      js = js.slice(0, spec.getStart(ast)) + JSON.stringify(output(spec.text)) + js.slice(spec.end);
    }
    // `import('./x.ts')` keeps a verb out of the start of the others. Its module ships as well.
    js = js.replace(/\bimport\('(\.{1,2}\/[\w./-]+\.ts)'\)/g, (_, text: string) => {
      compile(join(dirname(path), text));
      return `import(${JSON.stringify(output(text))})`;
    });
    writeFileSync(dest, js, { flag: 'wx' });
  }
  compile(entry);
  const bin = output(entry);
  chmodSync(join(stage, bin), 0o755);
  if (name === 'siso-ui') {
    const entries = readdirSync(join(source, 'examples'), { encoding: 'utf8', recursive: true }).toSorted((a, b) => a.localeCompare(b));
    for (const file of entries) {
      if (/^[\w-]+\/(?:brand|data|edg|screens\/[\w-]+\.spec)\.json$/.test(file)) compile(join('examples', file));
    }
  }
  if (source !== root) {
    copyFileSync(join(source, 'NOTICE'), join(stage, 'NOTICE'));
    files.add('NOTICE');
  }
  copyFileSync(join(root, 'LICENSE'), join(stage, 'LICENSE'));
  const meta = META[name];
  writeFileSync(join(stage, 'README.md'), `# ${name}\n\n${meta.description}\n\n\`\`\`sh\n${meta.usage}\n\`\`\`\n\nMIT License — https://sisolabs.space\n`);
  files.add('README.md');
  const manifest: Manifest = {
    name, version, description: meta.description, type: 'module', license: 'MIT',
    homepage: 'https://sisolabs.space', repository, engines: { node: '>=22.18' },
    bin: { [name]: bin }, files: [...files].toSorted((a, b) => a.localeCompare(b)),
  };
  writeFileSync(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  const tarball = execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--offline'], { cwd: stage, encoding: 'utf8' }).trim();
  assert.equal(tarball, `${name}-${version}.tgz`);
  return { tarball: join(stage, tarball), manifest };
}

function smoke({ tarball, manifest }: { tarball: string; manifest: Manifest }): string {
  const { name } = manifest;
  const home = mkdtempSync('/tmp/public-cli-smoke-');
  try {
    const env = { HOME: home, PATH: process.env['PATH'] };
    const cwd = join(home, 'empty repo');
    mkdirSync(cwd);
    execFileSync('tar', ['-xzf', tarball], { cwd: home, env });
    const pkg = join(home, 'package');
    assert.equal(readFileSync(join(pkg, 'package.json'), 'utf8'), JSON.stringify(manifest, null, 2) + '\n');
    assert.equal(manifest.dependencies, undefined);
    assert.match(readFileSync(join(pkg, 'LICENSE'), 'utf8'), /MIT License/);
    for (const file of readdirSync(pkg, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      assert.match(file.name, /^(?:LICENSE|NOTICE|README\.md|[\w.-]+\.(?:json|mjs))$/);
    }
    const run = (cmd: string, ...args: string[]): string => execFileSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: 15_000 });
    const cli = (...args: string[]): string => run('npm', 'exec', '--yes', `--package=${tarball}`, '--', name, ...args);
    if (name === 'siso-ui-check') {
      writeFileSync(join(cwd, 'button.tsx'), '<button style={{color:"#123456"}}>Open</button>');
      const text = cli('.');
      assert.equal(text, '1 file(s), 0 finding(s)\n');
      return text.trimEnd();
    }
    if (name === 'siso-ui') {
      const listing = parseJson(cli('list', '--json'));
      assert.ok(isRecord(listing) && isList(listing['looks']));
      assert.equal(listing['looks'].length, 137);
      assert.ok(listing['looks'].includes('stripe'));
      cli('add', 'agency-ops', '--look', 'stripe');
      assert.match(readFileSync(join(cwd, 'siso-ui/agency-ops/Ledger.tsx'), 'utf8'), /DNA_ID = "stripe"/);
      assert.ok(lstatSync(join(cwd, 'siso-ui/agency-ops/runtime/contract/index.ts')).isFile());
      const text = cli('showcase');
      assert.match(readFileSync(text.trim(), 'utf8'), /<select id="look">/);
      return text.trimEnd();
    }
    if (name === 'siso-cache-lint') {
      writeFileSync(join(cwd, 'AGENTS.md'), 'Stable.\n');
      const text = cli('--cost-report');
      assert.match(text, /^siso-cache-lint: ok, .*no finding\nboot prefix: AGENTS\.md \(8 B\)/);
      assert.match(text, /claude-opus-5-6/);
      assert.match(text, /claude-sonnet-5-6/);
      assert.match(text, /gpt-6/);
      return text.trimEnd();
    }
    if (name === 'siso-ci') {
      writeFileSync(join(cwd, 'go.mod'), 'module sample\n');
      const text = cli('init', '--dry-run');
      assert.match(text, /"cmd": \["go","test","\.\/\.\.\."\][^]*ci-fast\.yml@[^]*found go; nothing written/);
      assert.deepEqual(readdirSync(cwd), ['go.mod']);
      assert.match(cli('lane-gate', '--help'), /^usage: siso ci lane-gate/);
      assert.equal(cli('shard', '--shard', '1/1', '--files', 'b,a'), 'a\nb\n');
      assert.match(cli('fast-env'), /^TZ=UTC\nTMPDIR=/);
      writeFileSync(join(cwd, 'ci.log'), 'not ok 1 - adds\n');
      assert.throws(() => cli('digest', '--log', 'ci.log'), error => isRecord(error) && error['status'] === 1 && /\[tap\] adds/.test(String(error['stdout'])));
      const contract = {
        schema: 'siso.bedrock-ci/1', checks: [{ name: 'node', cmd: ['node', '--version'] }], clocks: { edit: ['node'], pr: ['node'], trunk: ['node'] },
        runner: { runsOn: 'x', cacheDir: 'build', pgPoolMode: 'off' }, gates: { static: true, 'fast-gates': true },
        cachePolicy: { edit: 'read-only', pr: 'read-only', trunk: 'read-only' },
      };
      writeFileSync(join(cwd, 'bedrock-ci.json'), JSON.stringify(contract));
      const gated = (error: unknown): boolean => isRecord(error) && error['status'] === 2 && /nothing ran: fast-gates/.test(String(error['stderr']));
      assert.throws(() => cli('run', '--clock', 'pr'), gated);
      assert.match(cli('run', '--clock', 'pr', '--without', 'fast-gates'), /PASS node [^]*"ok":true,"engine":"packed".*"notRun":\["fast-gates"\]/);
      return text.trimEnd().split('\n').at(-1) ?? '';
    }
    if (name === 'siso-ci-bench') {
      mkdirSync(join(cwd, '.github/workflows'), { recursive: true });
      writeFileSync(join(cwd, '.github/workflows/ci.yml'), 'on: pull_request\njobs:\n  test:\n    steps:\n      - with:\n          fetch-depth: 0\n');
      const report = parseJson(cli('--repo', '.', '--mode', 'fast', '--json'));
      assert.ok(isRecord(report) && isRecord(report['ec1']) && isRecord(report['powerScore']));
      assert.equal(report['schema'], 'siso.ci-bench/1');
      assert.ok(Number(report['ec1']['smellCount']) > 0, 'the planted smell is found');
      assert.equal(report['powerScore']['status'], 'partial');
      assert.match(cli('--repos', `${cwd},${pkg}`, '--mode', 'fast'), /empty repo · power [\d.]+\/100/); // worker threads load the packed files
      return `${name} smells ${String(report['ec1']['smellCount'])}, power ${String(report['powerScore']['value'])}`;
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
    const text = cli('--test', 'node --test answer.mjs', '--test-file', 'answer.mjs');
    assert.match(text, /^Before ❌ 1 failed — answer\nAfter  ✅ 1 passed\nReproduce: npx siso-prove-fix .*--test-file "answer.mjs"\n$/);
    assert.equal(run('git', 'status', '--porcelain'), '');
    return text.trimEnd();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

directory(out);
for (const name of ['siso-prove-fix', 'siso-cache-lint', 'siso-ui', 'siso-ui-check', 'siso-ci', 'siso-ci-bench'] as const) {
  const built = pack(name, PUBLIC_ENTRY[name] ?? `bin/${name}.ts`);
  process.stdout.write(`${built.tarball}\n${smoke(built)}\n`);
}
