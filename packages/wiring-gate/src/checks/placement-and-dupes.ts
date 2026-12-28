import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, matchesGlob, relative, resolve } from 'node:path';
import { capture, choice, integer, list, object, optional, read, reject, text, walk, type Issue, type Output } from '../input.ts';
import { pillars } from '../shard-schema.ts';
import { ratchet } from './ratchet.ts';

const boundary = object({
  repo: text, forbidden: text, belongs_in: choice(...pillars), content_regex: optional(text),
});
const pair = object({
  left: text, right: text, include: text, by: optional(list(choice('basename', 'hash'))),
});
const manifest = object({
  rules: optional(list(boundary)), pairs: optional(list(pair)),
  ratchet_limit: optional(integer(0)), baseline: optional(list(text, 0)),
});

function signatures(file: string, by: string[]) {
  const keys = [];
  if (by.includes('basename')) keys.push('name:' + basename(file));
  if (by.includes('hash')) keys.push('sha256:' + createHash('sha256').update(readFileSync(file)).digest('hex'));
  return keys;
}

function duplicates(base: string, spec: Output<typeof pair>) {
  const { by = ['basename', 'hash'], include } = spec;
  const left = resolve(base, spec.left);
  const right = resolve(base, spec.right);
  if (left === right) throw new Error('duplicate scan requires different roots');
  const files = (root: string) => walk(root).filter(path => matchesGlob(relative(root, path), include));
  const index = new Map<string, string[]>();
  const findings = new Set<string>();
  for (const file of files(left)) {
    for (const key of signatures(file, by)) {
      const paths = index.get(key) ?? [];
      paths.push(relative(base, file));
      index.set(key, paths);
    }
  }
  for (const file of files(right)) {
    for (const key of signatures(file, by)) {
      for (const first of index.get(key) ?? []) findings.add(`duplicate ${first} = ${relative(base, file)}`);
    }
  }
  return [...findings];
}

export function checkPlacement(base: string, input: unknown) {
  const errors: Issue[] = [];
  const violations: string[] = [];
  if (!manifest(input, 'placement', errors)) return { ok: false, errors, findings: violations };
  if (!input.rules && !input.pairs) reject(errors, 'placement', 'expected rules or pairs');
  for (const rule of input.rules ?? []) {
    capture(errors, rule.repo, () => {
      const root = resolve(base, rule.repo);
      const pattern = rule.content_regex ? new RegExp(rule.content_regex, 'm') : undefined;
      for (const file of walk(root)) {
        if (!matchesGlob(relative(root, file), rule.forbidden)) continue;
        if (!pattern || pattern.test(read(file))) violations.push(`ADR-0031 ${relative(base, file)} belongs in ${rule.belongs_in}`);
      }
    });
  }
  for (const spec of input.pairs ?? []) {
    const found = capture(errors, spec.left + ' / ' + spec.right, () => duplicates(base, spec));
    if (found) violations.push(...found);
  }
  return ratchet(errors, 'placement', violations, input.ratchet_limit, input.baseline);
}
