// SPDX-License-Identifier: MIT
import { existsSync, globSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseJson } from '../../contract/contract.api.ts';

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
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
}
export function audit(root: string, day = new Date().toISOString().slice(0, 10)) {
  const read = (file: string) => readFileSync(join(root, file), 'utf8');
  const dirs = (dir: string) => readdirSync(join(root, dir), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
  const manifest = parseJson(read('package.json')) as { exports?: unknown; bin?: Record<string, string>; scripts: Record<string, string> };
  const exports = strings(manifest.exports);
  const live = new Set<string>();
  const cliSources = [...Object.values(manifest.scripts), ...Object.values(manifest.bin ?? {}), read('bin/siso-check.ts')];
  for (const src of cliSources) {
    for (const m of src.matchAll(/\bpackages\/([a-z0-9-]+)\//g)) if (m[1]) live.add(m[1]);
  }
  const findings: Finding[] = [];
  const add = (kind: string, file: string, detail: string, line = 1) => findings.push({ code: 'WIRING_' + kind, file, detail, line });
  const lineAt = (source: string, pos: number) => source.slice(0, pos).split('\n').length;
  const allowFile = 'wiring-allowlist.json';
  const allow: Record<string, { reviewBy: string }> = existsSync(join(root, allowFile))
    ? parseJson(read(allowFile)) as Record<string, { reviewBy: string }> : {};
  for (const file of files(root)) {
    const source = read(file);
    if (testFile.test(file) === false && /import|export|require/.test(source)) {
      const imports = /\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)['"](\.[^'"]+)['"]/g;
      for (const m of source.matchAll(imports)) {
        const target = normalize(join(dirname(file), m[1] ?? ''));
        const name = /^packages\/([^/]+)/.exec(target)?.[1];
        if (name && live.has(name) === false && file.startsWith('packages/' + name + '/') === false
          && existsSync(join(root, target)) && /^(from|import|require)\b/.test(mask(source).slice(m.index))) live.add(name);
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
  for (const name of dirs('packages')) {
    const prefix = './packages/' + name + '/';
    const sunset = allow[name]?.reviewBy;
    if (sunset && /^\d{4}-\d\d-\d\d$/.test(sunset) && new Date(sunset).toISOString().startsWith(sunset) && sunset >= day) continue;
    const exported = exports.some(path => path.startsWith(prefix) || (path.includes('*') &&
      globSync(path, { cwd: root }).some(hit => ('./' + hit).startsWith(prefix))));
    if (exported || live.has(name)) continue;
    add('ORPHAN_PACKAGE', 'packages/' + name, 'no public export or external production import');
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
  const args = process.argv.slice(2);
  const strictWiring = args.includes('--strict-wiring');
  const target = args.find((a) => !a.startsWith('-')) ?? '.';
  const all = audit(target);
  const findings = strictWiring ? all.filter((f) => f.code !== 'WIRING_PERF_ANTI_PATTERN') : all;
  process.stdout.write('[\n' + findings.map((row) => JSON.stringify(row)).join(',\n') + '\n]\n');
  process.exitCode = Number(findings.length > 0);
}
