// KV Prefix-Cache Killer Linter: detects dynamic timestamps, clocks, telemetry, UUIDs, and mutable
// version/counters placed in the first 60% of prompts, skills, context packets, or agent-kit templates
// before static instructions (where a single changing byte busts the remaining KV prefix cache).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

export type KvKillerKind =
  | 'dynamic-timestamp'
  | 'dynamic-clock-call'
  | 'dynamic-telemetry'
  | 'dynamic-uuid-entropy'
  | 'mutable-version-counter';

export interface KvCacheFinding {
  readonly file: string;
  readonly line: number;
  readonly location: string;
  readonly kind: KvKillerKind;
  readonly token: string;
  readonly offsetRatio: number;
  readonly prefixBytesInvalidated: number;
  readonly totalBytes: number;
  readonly fix: string;
}

export interface KvCacheLintReport {
  readonly schema: 'siso.kv-cache-lint/1';
  readonly elapsedMs: number;
  readonly filesScanned: number;
  readonly totalBytesScanned: number;
  readonly totalPrefixBytesInvalidated: number;
  readonly ok: boolean;
  readonly findings: readonly KvCacheFinding[];
}

export interface KvCacheLintOptions {
  readonly prefixWindowRatio?: number;
  readonly includeExtraPaths?: readonly string[];
}

interface PatternSpec {
  readonly kind: KvKillerKind;
  readonly regex: RegExp;
  readonly modes: 'all' | 'text-json' | 'ts-template';
  readonly fix: (token: string) => string;
}

const DEFAULT_PREFIX_WINDOW = 0.6;
const NEGATED_ADVICE_RE = /\b(?:never|avoid|do not|don't|forbid|ban|no)\b[^.\n]{0,40}$/i;
const TS_TEMPLATE_CTX_RE = /\b(?:manifest|prompt|template|preamble|instruction|header|system|context|status)\b/i;

const PATTERNS: readonly PatternSpec[] = [
  {
    kind: 'dynamic-timestamp',
    regex: /\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?\b/g,
    modes: 'all',
    fix: (t) => `Move dynamic timestamp (${t}) into an append-only suffix block after static rules.`,
  },
  {
    kind: 'dynamic-timestamp',
    regex: /\{\{\s*(?:now|date|today|timestamp|datetime|current_?date)\b[^}]*\}\}|\$\(\s*g?date\b[^)]*\)|!`[^`\n]*\bg?date\b[^`\n]*`/gi,
    modes: 'text-json',
    fix: (t) => `Move dynamic clock interpolation (${t}) into an append-only suffix block after static rules.`,
  },
  {
    kind: 'dynamic-clock-call',
    regex: /\b(?:Date\.now|performance\.now)\s*\(|\bnew\s+Date\s*\(\s*\)|\bprocess\.uptime\s*\(/g,
    modes: 'all',
    fix: (t) => `Inject clock value or move ${t} into an append-only volatile telemetry suffix block.`,
  },
  {
    kind: 'dynamic-telemetry',
    regex: /"(?:elapsedMs|wallMs|benchP50Ms|grade100|latencyMs|durationMs|commitSha|headSha|gitSha|runId|run_id|sessionId)"\s*:/g,
    modes: 'text-json',
    fix: (t) => `Move dynamic telemetry key (${t}) to an append-only suffix block so static fields stay KV-cached.`,
  },
  {
    kind: 'dynamic-telemetry',
    regex: /\b(?:elapsedMs|wallMs|benchP50Ms|grade100|latencyMs|commitSha|headSha|gitSha|runId|run_id)\s*[:=]/g,
    modes: 'all',
    fix: (t) => `Move dynamic telemetry (${t}) to an append-only suffix block past the 60% static prefix.`,
  },
  {
    kind: 'dynamic-uuid-entropy',
    regex: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b(?:randomUUID|Math\.random)\s*\(|\{\{\s*(?:uuid|nonce|random)\b[^}]*\}\}/gi,
    modes: 'all',
    fix: (t) => `Derive a stable content hash or move volatile entropy (${t}) to an append-only suffix block.`,
  },
  {
    kind: 'mutable-version-counter',
    regex: /^\s*reviewBy\s*:\s*["']?\d{4}-\d{2}-\d{2}["']?/gm,
    modes: 'text-json',
    fix: (t) => `Move mutable expiry metadata (${t.trim()}) to a footer/registry or append-only suffix block.`,
  },
  {
    kind: 'mutable-version-counter',
    regex: /"(?:version|kitVersion|skillsCount|sourceLines|turnCount|iteration|buildNumber)"\s*:\s*(?:"[^"]+"|\d+)/g,
    modes: 'text-json',
    fix: (t) => `Move mutable version/counter (${t}) after static instructions into an append-only suffix block.`,
  },
  {
    kind: 'mutable-version-counter',
    regex: /\b(?:kitVersion|turnCount|iteration|buildNumber|promptVersion)\s*:\s*[^,\n}]+/g,
    modes: 'ts-template',
    fix: (t) => `Move mutable version/counter field (${t.trim()}) to the tail of the template/manifest payload.`,
  },
];

function computeLineStarts(text: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineForIndex(lineStarts: readonly number[], index: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = lineStarts[mid] ?? 0;
    if (start <= index) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function isTsCommentLine(lineText: string): boolean {
  const t = lineText.trimStart();
  return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*');
}

function hasTemplateContextNear(lines: readonly string[], lineNum: number): boolean {
  const from = Math.max(0, lineNum - 6);
  const to = Math.min(lines.length, lineNum + 2);
  for (let i = from; i < to; i += 1) {
    if (TS_TEMPLATE_CTX_RE.test(lines[i] ?? '')) return true;
  }
  return false;
}

/** Lint one prompt, skill, JSON context packet, or template source for KV prefix-cache killers in its first 60%. */
export function lintKvPrefixContent(
  file: string,
  content: string,
  opts?: { readonly prefixWindowRatio?: number },
): KvCacheFinding[] {
  const totalBytes = Buffer.byteLength(content, 'utf8');
  if (totalBytes === 0) return [];
  const ratio = opts?.prefixWindowRatio ?? DEFAULT_PREFIX_WINDOW;
  const cutoffBytes = Math.ceil(totalBytes * ratio);
  const isTs = /\.[cm]?tsx?$/.test(file);
  const lines = content.split('\n');
  const lineStarts = computeLineStarts(content);
  const seen = new Set<string>();
  const out: KvCacheFinding[] = [];

  for (const spec of PATTERNS) {
    if (isTs && spec.modes === 'text-json') continue;
    if (!isTs && spec.modes === 'ts-template') continue;
    for (const match of content.matchAll(spec.regex)) {
      const idx = match.index;
      if (idx === undefined) continue;
      const byteOffset = Buffer.byteLength(content.slice(0, idx), 'utf8');
      if (byteOffset >= cutoffBytes) continue;
      const prefixBytesInvalidated = totalBytes - byteOffset;
      if (prefixBytesInvalidated <= 0) continue;

      const line = lineForIndex(lineStarts, idx);
      const lineText = lines[line - 1] ?? '';
      if (isTs) {
        if (isTsCommentLine(lineText)) continue;
        if (!hasTemplateContextNear(lines, line)) continue;
      } else {
        const lineCol = idx - (lineStarts[line - 1] ?? 0);
        const beforeInLine = lineText.slice(0, Math.max(0, lineCol));
        if (NEGATED_ADVICE_RE.test(beforeInLine)) continue;
      }

      const key = `${line}:${spec.kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const token = match[0].trim().slice(0, 64);
      out.push({
        file,
        line,
        location: `${file}:${line}`,
        kind: spec.kind,
        token,
        offsetRatio: Number((byteOffset / totalBytes).toFixed(4)),
        prefixBytesInvalidated,
        totalBytes,
        fix: spec.fix(token),
      });
    }
  }
  return out.toSorted((a, b) => a.line - b.line || a.kind.localeCompare(b.kind));
}

/** Discover standard prompt/skill/context/agent-kit template files inside a repository. */
export function discoverKvLintTargets(repoRoot: string, extra?: readonly string[]): string[] {
  const root = resolve(repoRoot);
  const found = new Set<string>();
  const addIfFile = (rel: string): void => {
    const abs = join(root, rel);
    if (existsSync(abs) && statSync(abs).isFile()) found.add(rel.split(sep).join('/'));
  };

  addIfFile('AGENTS.md');
  addIfFile('BEDROCK-STATUS.json');

  const skillsDir = join(root, 'skills');
  if (existsSync(skillsDir) && statSync(skillsDir).isDirectory()) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) addIfFile(join('skills', entry.name, 'SKILL.md'));
    }
  }

  const agentKitDir = join(root, 'packages', 'agent-kit');
  if (existsSync(agentKitDir) && statSync(agentKitDir).isDirectory()) {
    for (const entry of readdirSync(agentKitDir, { withFileTypes: true })) {
      if (entry.isFile() && /\.(?:ts|md|json)$/.test(entry.name) && !entry.name.endsWith('.test.ts')) {
        addIfFile(join('packages', 'agent-kit', entry.name));
      }
    }
  }

  for (const rel of extra ?? []) {
    const norm = relative(root, resolve(root, rel)).split(sep).join('/');
    if (!norm.startsWith('..')) addIfFile(norm);
  }
  return [...found].toSorted();
}

/** Scan a repository's prompts, skills, BEDROCK-STATUS.json, and agent-kit templates for KV prefix-cache killers. */
export function lintKvPrefixRepo(repoRoot: string, opts: KvCacheLintOptions = {}): KvCacheLintReport {
  const t0 = performance.now();
  const root = resolve(repoRoot);
  const targets = discoverKvLintTargets(root, opts.includeExtraPaths);
  const findings: KvCacheFinding[] = [];
  let totalBytesScanned = 0;
  let totalPrefixBytesInvalidated = 0;

  for (const rel of targets) {
    const content = readFileSync(join(root, rel), 'utf8');
    totalBytesScanned += Buffer.byteLength(content, 'utf8');
    const fileFindings = lintKvPrefixContent(
      rel,
      content,
      opts.prefixWindowRatio === undefined ? undefined : { prefixWindowRatio: opts.prefixWindowRatio },
    );
    if (fileFindings.length > 0) {
      findings.push(...fileFindings);
      totalPrefixBytesInvalidated += Math.max(...fileFindings.map((f) => f.prefixBytesInvalidated));
    }
  }

  return {
    schema: 'siso.kv-cache-lint/1',
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    filesScanned: targets.length,
    totalBytesScanned,
    totalPrefixBytesInvalidated,
    ok: findings.length === 0,
    findings,
  };
}

export function formatKvCacheReport(report: KvCacheLintReport): string {
  if (report.ok) {
    return `KV-CACHE PASS ${report.filesScanned} files (${report.totalBytesScanned}B, 0 killers) ${report.elapsedMs}ms\n`;
  }
  const lines = [
    `KV-CACHE FAIL ${report.findings.length} killer(s) across ${report.filesScanned} files `
      + `(${report.totalPrefixBytesInvalidated}/${report.totalBytesScanned}B invalidated) ${report.elapsedMs}ms`,
  ];
  for (const f of report.findings) {
    lines.push(`  ${f.location} [${f.kind}] invalidates ${f.prefixBytesInvalidated}B (${Math.round(f.offsetRatio * 100)}%) — ${f.fix}`);
  }
  return `${lines.join('\n')}\n`;
}
