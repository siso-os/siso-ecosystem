// The cache lint in one call: the prompt surface, every rule over it, the price-table drift check and, on request,
// what the boot prefix costs per model on a hit and a miss. Exit 0 clean, 1 a finding, 2 when it cannot read the repo
// or a --prompts file (never reported as 0).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { surface } from './files.ts';
import { estimateTokens, TOKEN_FORMULA, type Cost } from './pricing.ts';
import { budget, lintCode, lintMarkdown, type Finding } from './rules.ts';

export interface Policy {
  readonly costs: (tokens: number) => readonly Cost[];
  readonly source: string;
  readonly drift?: (root: string) => readonly Finding[];
  readonly strictBudget?: boolean;
}

export interface CacheLintOptions {
  readonly strictBudget?: boolean;
  readonly repo: string;
  readonly prompts: readonly string[];
  readonly costReport: boolean;
  readonly tokens: number | null;
}

export interface PrefixCost {
  readonly files: readonly { readonly file: string; readonly bytes: number }[];
  readonly bytes: number;
  readonly tokens: number;
  readonly tokensGrade: string;
  readonly costs: readonly Cost[];
  readonly source: string;
}

export interface CacheLintReport {
  readonly exit: 0 | 1 | 2;
  readonly error: string | null;
  readonly markdown: number;
  readonly code: number;
  readonly findings: readonly Finding[];
  readonly cost: PrefixCost | null;
}

const failed = (error: string): CacheLintReport => ({ exit: 2, error, markdown: 0, code: 0, findings: [], cost: null });
const byPlace = (a: Finding, b: Finding): number => a.file.localeCompare(b.file) || a.line - b.line || a.code.localeCompare(b.code);

function prefixCost(root: string, boot: readonly string[], tokens: number | null, policy: Policy): PrefixCost {
  const files = boot.map((file) => ({ file, bytes: statSync(join(root, file)).size }));
  const bytes = files.reduce((n, f) => n + f.bytes, 0);
  const t = tokens ?? estimateTokens(bytes);
  return { files, bytes, tokens: t, tokensGrade: tokens === null ? TOKEN_FORMULA : 'MEASURED: --tokens', costs: policy.costs(t), source: policy.source };
}

export function scan(o: CacheLintOptions, policy: Policy): CacheLintReport {
  if (!existsSync(o.repo) || !statSync(o.repo).isDirectory()) return failed(`--repo ${o.repo} is not a directory`);
  const extra: string[] = [];
  for (const p of o.prompts) {
    const rel = relative(o.repo, resolve(o.repo, p)).split('\\').join('/');
    const inside = !rel.startsWith('..') && !isAbsolute(rel);
    if (!inside || !existsSync(join(o.repo, rel)) || !statSync(join(o.repo, rel)).isFile()) {
      return failed(`--prompts ${p} is not a file inside the repo`);
    }
    extra.push(rel);
  }
  const s = surface(o.repo, extra);
  const read = (f: string): string => readFileSync(join(o.repo, f), 'utf8');
  const findings = [
    ...s.markdown.flatMap((f) => {
      const text = read(f);
      return [...(o.strictBudget || policy.strictBudget ? budget(f, text) : []), ...lintMarkdown(f, text)];
    }),
    ...s.code.flatMap((f) => lintCode(f, read(f), extra.includes(f))),
    ...(policy.drift?.(o.repo) ?? []),
  ].toSorted(byPlace);
  return {
    exit: findings.length ? 1 : 0, error: null, markdown: s.markdown.length, code: s.code.length, findings,
    cost: o.costReport ? prefixCost(o.repo, s.boot, o.tokens, policy) : null,
  };
}
