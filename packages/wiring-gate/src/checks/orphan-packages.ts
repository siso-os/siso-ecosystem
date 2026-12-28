import { existsSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { isRecord } from '../../../contract/contract.api.ts';
import { capture, expand, integer, json, list, object, optional, read, reject, text, walk, type Issue } from '../input.ts';
import { type checkLifecycle, deadline } from './shard-lifecycle.ts';
import { ratchet } from './ratchet.ts';

const manifest = object({
  pending: optional(list(object({ package: text, shard: text }))),
  packages: list(text), consumers: list(text), limit: optional(integer(0)), baseline: optional(list(text, 0)),
});

function packageName(directory: string) {
  const file = join(directory, 'package.json');
  if (!existsSync(file)) return basename(directory);
  const pkg = json(read(file));
  if (!isRecord(pkg) || typeof pkg['name'] !== 'string' || !pkg['name'].trim()) throw new Error('expected package name');
  return pkg['name'];
}

function scripts(content: string) {
  const pkg = json(content);
  if (!isRecord(pkg)) throw new Error('expected package manifest');
  const commands = pkg['scripts'];
  if (commands === undefined) return [];
  if (!isRecord(commands)) throw new Error('expected scripts object');
  return Object.values(commands).map(value => {
    if (typeof value !== 'string') throw new Error('expected script string');
    return value;
  });
}

function scriptCommands(file: string, content: string) {
  if (basename(file) === 'package.json') return scripts(content);
  const code = content.replace(/(^|\s)#[^\n]*/gm, '$1');
  if (/\.ya?ml$/.test(file)) {
    const lines = code.matchAll(/^([ \t]*(?:-[ \t]*)?)(?:uses|run):[ \t]*(.*)$/gm);
    const blocks = [];
    for (const line of lines) {
      const command = line[2] ?? '';
      if (/^[|>]/.test(command)) {
        const indent = line[1]?.length ?? 0;
        for (const next of code.slice(line.index + line[0].length).split('\n')) {
          if (next.trim() && next.search(/\S/) <= indent) break;
          blocks.push(next);
        }
      } else blocks.push(command);
    }
    return blocks;
  }
  return [code];
}

function references(file: string): string[] {
  if (!/\.(?:[cm]?[jt]sx?|sh|bash|ya?ml)$/.test(file) && basename(file) !== 'package.json') return [];
  const content = read(file);
  if (/\.[cm]?[jt]sx?$/.test(file)) {
    // Consume quoted literals and comments as whole tokens so examples inside them aren't callers.
    const re = /\b(?:from|import|require)\s*\(?\s*['"]([^'"\n]+)['"]|\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g;
    return [...content.matchAll(re)].flatMap(match => match[1] ? [match[1]] : []);
  }
  const parts = scriptCommands(file, content).flatMap(command => command.split(/[;&|\n]+/));
  return parts.filter(part => !/^\s*(?:echo|printf)\b/.test(part)).flatMap(command => command.split(/[\s"'=;|&()]+/).filter(Boolean));
}

function consumerFiles(base: string, pattern: string) {
  const path = resolve(base, pattern);
  if (existsSync(path) && statSync(path).isDirectory()) return walk(path);
  return expand(base, pattern);
}

const inside = (parent: string, file: string) => file === parent || file.startsWith(parent + sep);

export function checkOrphans(base: string, input: unknown, lifecycle?: ReturnType<typeof checkLifecycle>) {
  const errors: Issue[] = [];
  const packages: { id: string; name: string; wired_callers: number; exempt: boolean }[] = [];
  if (!manifest(input, 'orphans', errors)) return { ok: false, errors, packages };
  const active = new Set<string>();
  if (lifecycle) {
    errors.push(...lifecycle.errors);
    for (const shard of lifecycle.shards) {
      if (deadline(shard) !== undefined && !lifecycle.stuck.has(shard.id)) active.add(shard.id);
    }
  }
  const callers = new Map<string, string[]>();
  for (const pattern of input.consumers) {
    for (const file of capture(errors, pattern, () => consumerFiles(base, pattern)) ?? []) {
      if (!callers.has(file)) callers.set(file, capture(errors, file, () => references(file)) ?? []);
    }
  }
  const paths = input.packages.flatMap(pattern => capture(errors, pattern, () => expand(base, pattern, true)) ?? []);
  if (!callers.size) reject(errors, 'orphans.consumers', 'no files to inspect');
  const names = new Set<string>();
  for (const directory of new Set(paths)) {
    const id = relative(base, directory);
    const name = capture(errors, id, () => packageName(directory));
    if (!name) continue;
    if (names.has(name)) reject(errors, id, 'ambiguous package name ' + name);
    names.add(name);
    let count = 0;
    for (const [file, refs] of callers) {
      if (inside(directory, file)) continue;
      const wired = refs.some(ref => ref === name || ref.startsWith(name + '/')
        || inside(directory, resolve(dirname(file), ref)) || inside(directory, resolve(base, ref)));
      if (wired) count++;
    }
    const pending = input.pending?.some(link => link.package === id && active.has(link.shard));
    packages.push({ id, name, wired_callers: count, exempt: count === 0 && (active.has(name) || pending === true) });
  }
  for (const link of input.pending ?? []) {
    if (!packages.some(pkg => pkg.id === link.package) || !active.has(link.shard)) reject(errors, link.package, 'unresolved pending link');
  }
  const orphans = packages.filter(pkg => !pkg.exempt && !pkg.wired_callers).map(pkg => pkg.id);
  return { ...ratchet(errors, 'orphans', orphans, input.limit, input.baseline), packages };
}
