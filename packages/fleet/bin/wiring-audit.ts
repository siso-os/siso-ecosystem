// SPDX-License-Identifier: MIT
import { existsSync, globSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseJson } from '../../contract/contract.api.ts';
import { unwired } from './wiring-audit-modules.ts';

type Finding = { code: string; file: string; detail: string; line: number };
const ignored = new Set(['.git', 'node_modules', '.out', 'scratch', 'coverage']);
const testFile = /(?:^|\/)(?:tests?|fixtures|test-support)\/|\.(?:spec|test)\./;
const literal = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\x60(?:\\.|[^\x60\\])*\x60/g;
function mask(source: string, commentsOnly = false) {
  return source.replace(literal, part => commentsOnly && (part[0] === '/') === false ? part : part.replace(/[^\n]+/g, run => ' '.repeat(run.length)));
}
function* files(root: string, dir = ''): Generator<string> {
  for (const item of readdirSync(join(root, dir), { withFileTypes: true })) {
    const file = join(dir, item.name);
    if (ignored.has(item.name)) continue;
    if (item.isDirectory()) yield* files(root, file);
    else if (item.isFile() && /\.[cm]?[jt]sx?$/.test(file)) yield file;
  }
}
function callBody(code: string, start: number, open = '(', close = ')') {
  let depth = 1;
  for (let end = start; end < code.length; end++) {
    if (code[end] === open) depth++;
    if (code[end] === close) depth--;
    if (depth === 0) return code.slice(start, end);
  }
  throw new Error('Unbalanced call');
}
function inLoop(code: string, pos: number) {
  for (const loop of code.matchAll(/\b(?:for(?:\s+await)?|while)\s*\(/g)) {
    if (loop.index >= pos) break;
    const start = loop.index + loop[0].length;
    const body = start + callBody(code, start).length + 1;
    const first = body + (code.slice(body).match(/^\s*/)?.[0].length ?? 0);
    const end = code[first] === '{' ? first + 1 + callBody(code, first + 1, '{', '}').length : code.indexOf(';', first);
    if (pos >= first && (end < 0 || pos < end)) return true;
  }
  return false;
}
const DAY = 86_400_000, SELF = 'siso-os/siso-ecosystem';
/** One package is one node, wherever in it a file is; any other file is its own. */
const nodeOf = (path: string) => /^packages\/[^/]+\//.exec(path)?.[0] ?? path;
/** What a command line, a workflow or a dispatcher names. A comment, a test and a path filter call nothing. */
function* named(text: string) {
  for (const line of text.split('\n')) {
    if (/^\s*(?:#|\/\/|\/?\*)/.test(line)) continue;
    for (const [word] of line.matchAll(/[\w./*-]+/g)) {
      const path = word.replace(/^(?:\.{0,2}\/)+/, '');
      if (path.includes('**') === false && testFile.test(path) === false) yield nodeOf(path);
    }
  }
}
type Entry = { reviewBy?: unknown; consumer?: unknown };
/** What is wrong with an allowance, or null. `consumers`: the folder that holds a checkout of each consumer repo. */
function wrongWith(entry: Entry, day: string, consumers?: string): string | null {
  const { reviewBy, consumer } = entry;
  if ((reviewBy === undefined) === (consumer === undefined)) return 'needs one of consumer and reviewBy';
  if (reviewBy === undefined) {
    const [, owner, repo = '', path = ''] = /^([\w.-]+)\/([\w.-]+):([^\s:/][^\s:]*)$/.exec(String(consumer)) ?? [];
    if (owner === undefined || path.split('/').includes('..') || owner + '/' + repo === SELF) return 'consumer is not <owner>/<another repo>:<path>';
    return consumers === undefined || existsSync(join(consumers, repo, path)) ? null : 'consumer is not there: ' + String(consumer);
  }
  const until = typeof reviewBy === 'string' ? reviewBy : '';
  const at = /^\d{4}-\d\d-\d\d$/.test(until) ? Date.parse(until) : NaN;
  if (Number.isNaN(at) || new Date(at).toISOString().startsWith(until) === false) return 'reviewBy is not a date';
  if (at < Date.parse(day)) return 'reviewBy has passed: wire the package or delete it';
  return at > Date.parse(day) + 14 * DAY ? 'reviewBy is more than 14 days away' : null;
}
export function audit(root: string, day = new Date().toISOString().slice(0, 10), consumers?: string) {
  const read = (file: string) => readFileSync(join(root, file), 'utf8');
  const dirs = (dir: string) => readdirSync(join(root, dir), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
  const manifest = parseJson(read('package.json')) as { bin?: Record<string, string>; scripts: Record<string, string> };
  const flows = '.github/workflows';
  const roots = [...Object.values(manifest.scripts), ...Object.values(manifest.bin ?? {}), read('bin/siso-check.ts'), read('bin/siso.ts'),
    ...globSync(flows + '/*.yml', { cwd: root }).map(read)];
  // Whoever runs the foundation builder runs each pack's app.ts: it bundles every one it finds.
  const plugs = roots.some(text => text.includes('bin/foundation.ts')) ? globSync('packages/*/app.ts', { cwd: root }) : [];
  // A Set gives what is added while it is read, so walking it to its end is the fixpoint.
  const live = new Set([...roots, ...plugs].flatMap(text => [...named(text)]));
  const imported = new Map<string, Set<string>>();
  const findings: Finding[] = [];
  const add = (kind: string, file: string, detail: string, line = 1) => findings.push({ code: 'WIRING_' + kind, file, detail, line });
  const lineAt = (source: string, pos: number) => source.slice(0, pos).split('\n').length;
  const allowFile = 'wiring-allowlist.json';
  const allow = (existsSync(join(root, allowFile)) ? parseJson(read(allowFile)) : {}) as Record<string, Entry>;
  const sources = new Map(globSync('packages/*/{workspace,*/package}.blood', { cwd: root }).map(file => [file, read(file)]));
  for (const file of files(root)) {
    const source = read(file);
    if (testFile.test(file) === false) sources.set(file, mask(source, true));
    if (testFile.test(file) === false && /import|export|require/.test(source)) {
      const imports = /\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)['"](\.[^'"]+)['"]/g;
      for (const m of source.matchAll(imports)) {
        const target = normalize(join(dirname(file), m[1] ?? ''));
        if (existsSync(join(root, target)) === false || /^(from|import|require)\b/.test(mask(source).slice(m.index)) === false) continue;
        const from = nodeOf(file);
        imported.set(from, (imported.get(from) ?? new Set()).add(nodeOf(target)));
      }
    }
    if (/^(packages|test)\//.test(file) === false || /\b(cpSync|spawnSync|spawn)\s*\(/.test(source) === false) continue;
    const code = mask(source);
    for (const m of code.matchAll(/\b(cpSync|spawnSync|spawn)\s*\(/g)) {
      if ((m[1] === 'cpSync') === false && /(?:\.|\bstatic\s+)\s*$/.test(code.slice(Math.max(0, m.index - 16), m.index))) continue;
      const body = callBody(code, m.index + m[0].length);
      if (m[1] === 'cpSync') {
        if (file === 'test-support/clone.ts' || /\brecursive\s*:\s*true\b/.test(body) === false) continue;
        if (testFile.test(file) === false && inLoop(code, m.index) === false) continue;
      } else {
        const timeout = /\btimeout\s*:\s*([\w.]+)/.exec(body)?.[1];
        if ((timeout && Number(timeout.replaceAll('_', '')) > 0) || (timeout && /^[A-Za-z_$]/.test(timeout) && (timeout === 'undefined') === false)) continue;
        if (/\b(timeout|signal)\s*[,}]|\bsignal\s*:\s*[A-Za-z_$]/.test(body)) continue;
        const args = source.slice(m.index, m.index + m[0].length + body.length);
        if (/['"]--(?:test-)?timeout(?:=\d+['"]|['"]\s*,\s*['"]\d+['"])/.test(args)) continue;
      }
      add('PERF_ANTI_PATTERN', file, m[1] === 'cpSync' ? 'recursive copy' : m[1] + ' without local deadline', lineAt(code, m.index));
    }
  }
  for (const node of live) for (const next of imported.get(node) ?? []) live.add(next);
  const packages = dirs('packages');
  for (const [name, entry] of Object.entries(allow)) {
    const there = name.includes('/') ? packages.includes(name.split('/')[0] ?? '') && existsSync(join(root, 'packages', name)) : packages.includes(name);
    const wrong = there ? wrongWith(entry, day, consumers) : 'no such ' + (name.includes('/') ? 'module' : 'package');
    if (wrong) add('ALLOWANCE', allowFile, name + ': ' + wrong);
  }
  for (const name of packages) {
    if (live.has('packages/' + name + '/') || Object.hasOwn(allow, name)) continue;
    add('ORPHAN_PACKAGE', 'packages/' + name,
      'nothing that runs imports it (an export is no caller): wire it, or name its consumer or reviewBy in ' + allowFile);
  }
  // A package that is unwired, or allowed to be, answers for its modules.
  const starts = [...plugs, ...Object.values(manifest.scripts), ...Object.values(manifest.bin ?? {}),
    ...globSync([flows + '/*.yml', 'skills/*/SKILL.md'], { cwd: root }).map(file => read(file).replace(/^\s*#.*$/gm, ''))];
  for (const file of unwired(sources, starts)) {
    const [, name = ''] = file.split('/');
    if (live.has('packages/' + name + '/') === false || Object.hasOwn(allow, name) || Object.hasOwn(allow, file.slice('packages/'.length))) continue;
    add('ORPHAN_MODULE', file, 'its package is wired, but nothing that runs calls this: wire it, delete it, or name its consumer or reviewBy in ' + allowFile);
  }
  const dispatch = mask(read('bin/siso.ts'), true);
  const verbs = new Set(Array.from(dispatch.matchAll(/\bcase\s+['"]([\w-]+)['"]\s*:/g), m => m[1]));
  const tools = dispatch.match(/\bTOOLS[^=]*=\s*new Set\(\[([^\]]*)\]/)?.[1] ?? '';
  for (const m of tools.matchAll(/['"]([\w-]+)['"]/g)) verbs.add(m[1]);
  const docs = ['AGENTS.md', 'BEDROCK-STATUS.json', 'README.md', ...dirs('skills').map(d => 'skills/' + d + '/SKILL.md')];
  for (const file of docs) {
    const source = read(file);
    for (const m of source.matchAll(/\b(node\s+bin\/siso\.ts|npm\s+run)\s+(<[\w|-]+>|[\w][\w:-]*)/g)) {
      const raw = m[2] ?? '';
      if (raw.startsWith('<') && raw.includes('|') === false) continue;
      for (const verb of raw.replace(/[<>]/g, '').split('|')) {
        const valid = m[1]?.startsWith('node') ? verbs.has(verb) : Object.hasOwn(manifest.scripts, verb);
        if (valid === false) add('DEAD_CLI_COMMAND', file, m[1] + ' ' + verb, lineAt(source, m.index));
      }
    }
    if (file === 'README.md') continue;
    for (const m of source.matchAll(/\x60((?:packages|bin|docs|skills|specs)\/[^\s\x60]*)\x60/g)) {
      const path = m[1] ?? '';
      const pattern = path.replace(/<[\w-]+>/g, '*');
      const found = existsSync(join(root, path)) || (pattern.includes('*') && globSync(pattern, { cwd: root }).length > 0);
      if (found === false) add('MISSING_DOC_PATH', file, path, lineAt(source, m.index));
    }
  }
  const check = 'bin/siso-check.ts';
  const steps = mask(read(check), true).split(/function steps\([^)]*\)[^{]*\{/)[1]?.split(/\n\}/)[0] ?? '';
  for (const gate of ['bench', 'crater', 'wiring-audit']) {
    const rows = Array.from(steps.matchAll(/\{\s*name:\s*['"]([^'"]+)['"],\s*cmd:\s*\[([^\]]+)\]/g));
    const wired = rows.some(row => {
      if ((row[1] === gate) === false) return false;
      const argv = row[2]?.split(',').map(arg => arg.trim().replace(/^['"]|['"]$/g, '')) ?? [];
      if (argv[0] === 'NODE' && gate === 'crater' && argv[1] === '--test') {
        return argv[2] === 'packages/kit/crater.test.ts' && existsSync(join(root, argv[2]));
      }
      const script = argv[1] ?? '';
      return argv[0] === 'NODE' && [gate + '.ts', 'siso-' + gate + '.ts'].includes(script.split('/').at(-1) ?? '')
        && existsSync(join(root, script)) && ((gate === 'bench') === false || argv.includes('--check'));
    });
    if (wired === false) add('UNWIRED_GATE', check, gate);
  }
  return findings.toSorted((a, b) => a.file.localeCompare(b.file, 'en') || a.line - b.line || a.detail.localeCompare(b.detail, 'en'));
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'strict-wiring': { type: 'boolean' }, consumers: { type: 'string' } } });
  const all = audit(positionals[0] ?? '.', undefined, values.consumers);
  const findings = values['strict-wiring'] ? all.filter((f) => f.code !== 'WIRING_PERF_ANTI_PATTERN') : all;
  process.stdout.write('[\n' + findings.map((row) => JSON.stringify(row)).join(',\n') + '\n]\n');
  process.stderr.write(`wiring-audit: looked at ${[...files(positionals[0] ?? '.')].length} files\n`);
  process.exitCode = Number(findings.length > 0);
}
