// siso-agents-md-congruence-lint: deterministic zero-token AGENTS.md, CLAUDE.md shim, skill/spell, and CI gate linter.
//   node bin/siso-agents-md-congruence-lint.ts --repo <dir> [--max-root-bytes 32768] [--max-shim-bytes 500] [--max-skill-lines 65]
// Exit: 0 congruent, 1 drift/bloat/escape/undocumented CI gate, 2 repo unreadable or bad usage.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const RAIL_LAW_PATH = 'corpus/ABLATION-RAIL-SPLIT.json';
export const DEFAULT_MAX_ROOT_BYTES = 32_768;
export const DEFAULT_MAX_SHIM_BYTES = 500;
export const DEFAULT_MAX_SKILL_LINES = 65;

export interface LintOptions {
  readonly repo: string;
  readonly maxRootBytes?: number;
  readonly maxShimBytes?: number;
  readonly maxSkillLines?: number;
}

export interface SkillViolation {
  readonly file: string;
  readonly rule: 'skill/line-budget' | 'skill/frontmatter';
  readonly detail: string;
}

export interface PathEscape {
  readonly file: string;
  readonly line: number;
  readonly target: string;
  readonly reason: 'escapes-repo-root' | 'escapes-bundle-root' | 'absolute-path-escape';
}

export interface UndocumentedCiGate {
  readonly workflow: string;
  readonly line: number;
  readonly kind: 'ci-cap' | 'ci-shell-cap' | 'ci-script' | 'ci-tool';
  readonly gate: string;
}

export interface CongruenceReport {
  readonly ok: boolean;
  readonly exitCode: 0 | 1 | 2;
  readonly agentsBytes: number;
  readonly claudeShimValid: boolean;
  readonly skillViolations: readonly SkillViolation[];
  readonly pathEscapes: readonly PathEscape[];
  readonly undocumentedCiGates: readonly UndocumentedCiGate[];
  readonly wallMs: number;
  readonly tokens: 0;
  readonly costUsd: 0;
}

export interface RailLawSummary {
  readonly schema: string;
  readonly cheapRailTier: string;
  readonly frontierModels: readonly string[];
}

const SCRIPT_PAT =
  'lint|typecheck|sg|gates|locks|verify(?::[a-z-]+)?|test(?::[a-z-]+)?|check(?::[a-z-]+)?|oss-check|doc-gc|' +
  'cache-lint|unsourced|diff-mutants|prove(?::[a-z-]+)?|formal(?::[a-z-]+)?|strictness|supply-lock|' +
  'sql-safety|strangler-seam|knip(?::[a-z-]+)?|skills|wiring-audit|audit|security|coverage';
const ENFORCEMENT_SCRIPT_RE = new RegExp(`^(?:${SCRIPT_PAT})$`);
const CAP_PAT =
  'threshold|min-coverage|coverage|max-warnings|max-bytes|max-lines|max-root-bytes|max-shim-bytes|' +
  'max-skill-lines|max-size|budget|limit|fail-below|fail-on';
const CAP_FLAG_RE = new RegExp(`--(${CAP_PAT})(?:=|\\s+)([^\\s'"&|;]+)`, 'g');
const SCRIPT_INVOCATION_RE = /\bnpm\s+run\s+([a-z0-9:_-]+)/g;
const NODE_GATE_RE = /\bnode\s+(?:bin|packages\/[^\s/]+(?:\/bin)?)\/([a-z0-9._-]+\.(?:ts|mjs|js))\b/g;
const SHELL_CAP_RE = /(?:^|\s)(-(?:gt|ge|lt|le)\s+(\d+))\b/;
const SHELL_CAP_CTX_RE = /\b(?:wc\s+-[clw]|stat\b|du\b|MAX_[A-Z0-9_]+|exit\s+1)\b/;
const SKIP_PAT =
  'curl|tar|sudo\\s+apt-get|apt-get|npm\\s+(?:ci|install|rebuild)|go\\s+install|docker\\s+|mkdir\\s+|' +
  'cd\\s+|ln\\s+|echo\\s+|printf\\s+|install\\s+|set\\s+-|if\\s+\\[|else|fi|for\\s+|done|pids=|' +
  'export\\s+|git\\s+|xargs\\s+';
const INSTALL_LINE_RE = new RegExp(`^(?:${SKIP_PAT})`);

const SCRIPT_ALIASES: Readonly<Record<string, readonly string[]>> = {
  sg: ['ast-grep'],
  'verify:ci': ['npm run verify'],
  'prove:verify-live': ['npm run prove'],
  'formal:typecheck': ['quint'],
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isEscaped = (rel: string): boolean => rel === '..' || rel.startsWith('../') || isAbsolute(rel);
const normalizeLine = (line: string): string => line.trim().replace(/\s+/g, ' ').toLowerCase();
const countLines = (text: string): number => (text.length === 0 ? 0 : text.replace(/\r?\n$/, '').split(/\r?\n/).length);
const hasWord = (haystack: string, needle: string): boolean =>
  new RegExp(`(?<![a-z0-9_-])${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9_-])`, 'i').test(haystack);

/** Loads and validates the machine-readable rail-split contract when present in the target repository. */
export function loadRailLaw(repoDir: string): RailLawSummary | null {
  const abs = join(resolve(repoDir), RAIL_LAW_PATH);
  if (!existsSync(abs)) return null;
  const parsed: unknown = JSON.parse(readFileSync(abs, 'utf8'));
  if (!isRecord(parsed)) return null;
  const schema = typeof parsed['schema'] === 'string' ? parsed['schema'] : '';
  const cheapRail = isRecord(parsed['cheapRail']) ? parsed['cheapRail'] : null;
  const frontierRail = isRecord(parsed['frontierRail']) ? parsed['frontierRail'] : null;
  const cheapRailTier = cheapRail && typeof cheapRail['tier'] === 'string' ? cheapRail['tier'] : '';
  const rawModels = frontierRail && Array.isArray(frontierRail['models']) ? frontierRail['models'] : [];
  const frontierModels = rawModels.filter((m): m is string => typeof m === 'string');
  if (schema === '' || cheapRailTier === '' || frontierModels.length === 0) return null;
  return { schema, cheapRailTier, frontierModels };
}

function checkClaudeShim(claudeText: string, agentsText: string, maxShimBytes: number): { readonly valid: boolean; readonly reason: string | null } {
  const bytes = Buffer.byteLength(claudeText, 'utf8');
  if (bytes > maxShimBytes) return { valid: false, reason: `CLAUDE.md is ${bytes} B, exceeding maxShimBytes ${maxShimBytes} B` };
  if (!/^\s*@AGENTS\.md\s*$/m.test(claudeText)) return { valid: false, reason: 'CLAUDE.md is missing an @AGENTS.md shim directive' };
  const nonBlank = claudeText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  if (nonBlank.length > 6) return { valid: false, reason: `CLAUDE.md has ${nonBlank.length} non-blank lines (thin shim max is 6)` };
  const headingCount = nonBlank.filter((l) => /^#{1,6}\s+/.test(l)).length;
  if (headingCount >= 2) return { valid: false, reason: `CLAUDE.md contains ${headingCount} markdown headings (duplicated prose)` };
  const agentLines = new Set(agentsText.split(/\r?\n/).map(normalizeLine).filter((l) => l.length >= 24));
  for (const raw of nonBlank) {
    if (raw === '@AGENTS.md') continue;
    const norm = normalizeLine(raw);
    if (norm.length >= 24 && agentLines.has(norm)) return { valid: false, reason: `CLAUDE.md duplicates AGENTS.md prose: "${raw.slice(0, 60)}"` };
  }
  return { valid: true, reason: null };
}

function hasUnclosedQuote(val: string): boolean {
  const first = val[0];
  if (first !== '"' && first !== "'") return false;
  return val.length < 2 || val.at(-1) !== first;
}

function validateYamlFrontmatter(text: string): string | null {
  const lines = (text.startsWith('\uFEFF') ? text.slice(1) : text).split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return 'missing opening --- YAML frontmatter delimiter';
  const closeIdx = lines.findIndex((l, idx) => idx > 0 && l.trim() === '---');
  if (closeIdx < 0) return 'unclosed YAML frontmatter (missing closing ---)';
  const keys = new Map<string, string>();
  let lastKey: string | null = null;
  for (let i = 1; i < closeIdx; i++) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (raw.startsWith('\t')) return `invalid tab indentation in frontmatter on line ${i + 1}`;
    if (/^\s+/.test(raw)) {
      if (lastKey === null) return `indented frontmatter line ${i + 1} before any key`;
      keys.set(lastKey, `${keys.get(lastKey) ?? ''} ${trimmed}`.trim());
      continue;
    }
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(raw);
    if (!m) return `malformed frontmatter line ${i + 1}: "${trimmed.slice(0, 48)}"`;
    const key = m[1] ?? '';
    const val = (m[2] ?? '').trim();
    if (keys.has(key)) return `duplicate frontmatter key "${key}" on line ${i + 1}`;
    if (hasUnclosedQuote(val)) return `unclosed quoted string for key "${key}" on line ${i + 1}`;
    keys.set(key, val.replace(/^['"]|['"]$/g, '').trim());
    lastKey = key;
  }
  if ((keys.get('name') ?? '') === '') return 'frontmatter missing required non-empty "name" field';
  if ((keys.get('description') ?? '') === '') return 'frontmatter missing required non-empty "description" field';
  return null;
}

function extractLinkTargets(line: string): string[] {
  const targets: string[] = [];
  for (const m of line.matchAll(/\[[^\]]*\]\(([^)\r\n]+)\)/g)) targets.push((m[1] ?? '').trim());
  const ref = /^\s*\[[^\]]+\]:\s*<?([^\s>]+)>?/.exec(line);
  if (ref?.[1]) targets.push(ref[1].trim());
  for (const m of line.matchAll(/\b(?:href|src)=["']([^"']+)["']/g)) targets.push((m[1] ?? '').trim());
  return targets.filter((t) => t.length > 0);
}

function cleanLinkTarget(raw: string): string {
  const stripped = raw.replace(/^<|>$/g, '').trim();
  const firstToken = stripped.split(/\s+/)[0] ?? '';
  return firstToken.split('#')[0]?.split('?')[0] ?? '';
}

function findPathEscapes(text: string, absFile: string, relFile: string, repoRoot: string, enforceBundleRoot: boolean): PathEscape[] {
  const escapes: PathEscape[] = [];
  const bundleRoot = dirname(absFile);
  const lines = text.split(/\r?\n/);
  let inFence = false;
  for (const [idx, line] of lines.entries()) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    for (const rawTarget of extractLinkTargets(line)) {
      const target = cleanLinkTarget(rawTarget);
      if (target === '' || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      if (target.startsWith('/') || target.startsWith('~/')) {
        escapes.push({ file: relFile, line: idx + 1, target, reason: 'absolute-path-escape' });
        continue;
      }
      const absTarget = resolve(bundleRoot, target);
      if (isEscaped(relative(repoRoot, absTarget))) {
        escapes.push({ file: relFile, line: idx + 1, target, reason: 'escapes-repo-root' });
      } else if (enforceBundleRoot && isEscaped(relative(bundleRoot, absTarget))) {
        escapes.push({ file: relFile, line: idx + 1, target, reason: 'escapes-bundle-root' });
      }
    }
  }
  return escapes;
}

function collectSkillAndSpellFiles(repoRoot: string): string[] {
  const found: string[] = [];
  const pairs: readonly (readonly [string, string])[] = [['skills', 'SKILL.md'], ['spells', 'SPELL.md']];
  for (const [folder, targetName] of pairs) {
    const base = join(repoRoot, folder);
    if (!existsSync(base) || !statSync(base).isDirectory()) continue;
    const entries = readdirSync(base, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = join(base, entry.name, targetName);
      if (existsSync(candidate) && statSync(candidate).isFile()) found.push(`${folder}/${entry.name}/${targetName}`);
    }
  }
  return found;
}

interface RunCommandLine {
  readonly line: number;
  readonly text: string;
}

function extractWorkflowRunLines(content: string): RunCommandLine[] {
  const out: RunCommandLine[] = [];
  const lines = content.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      i++;
      continue;
    }
    const blockMatch = /^(\s*)(?:-\s+)?run:\s*[|>][+-]?\s*(?:#.*)?$/.exec(raw);
    if (blockMatch) {
      const baseIndent = (blockMatch[1] ?? '').length + (raw.includes('- run:') ? 2 : 0);
      i++;
      while (i < lines.length) {
        const sub = lines[i] ?? '';
        const subTrim = sub.trim();
        if (subTrim === '') {
          i++;
          continue;
        }
        if (sub.length - sub.trimStart().length <= baseIndent) break;
        if (!subTrim.startsWith('#')) out.push({ line: i + 1, text: subTrim });
        i++;
      }
      continue;
    }
    const singleMatch = /^\s*(?:-\s+)?run:\s*(.+)$/.exec(raw);
    if (singleMatch?.[1]) {
      const cmd = singleMatch[1].trim().replace(/^['"]|['"]$/g, '');
      if (cmd !== '' && !cmd.startsWith('#')) out.push({ line: i + 1, text: cmd });
    }
    i++;
  }
  return out;
}

function isCapDocumented(agentsLower: string, flag: string, value: string): boolean {
  if (agentsLower.includes(`--${flag}`) || agentsLower.includes(flag.replace(/-/g, ' '))) return true;
  return flag === 'fail-below' && hasWord(agentsLower, value.toLowerCase()) && agentsLower.includes('gates');
}

function isScriptDocumented(agentsLower: string, script: string): boolean {
  if (agentsLower.includes(`npm run ${script}`)) return true;
  const aliases = SCRIPT_ALIASES[script];
  if (aliases && aliases.some((a) => agentsLower.includes(a))) return true;
  return hasWord(agentsLower, script);
}

function isNodeToolDocumented(agentsLower: string, fileName: string): boolean {
  const stem = fileName.replace(/\.(?:ts|mjs|js)$/, '');
  const shortStem = stem.replace(/^siso-/, '');
  return agentsLower.includes(fileName.toLowerCase()) || hasWord(agentsLower, stem) || (shortStem !== stem && hasWord(agentsLower, shortStem));
}

function scanWorkflowGates(repoRoot: string, agentsText: string): UndocumentedCiGate[] {
  const wfDir = join(repoRoot, '.github', 'workflows');
  if (!existsSync(wfDir) || !statSync(wfDir).isDirectory()) return [];
  const agentsLower = agentsText.toLowerCase();
  const findings: UndocumentedCiGate[] = [];
  const seen = new Set<string>();
  const record = (item: UndocumentedCiGate): void => {
    const key = `${item.workflow}::${item.gate}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(item);
  };
  for (const name of readdirSync(wfDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml')).toSorted()) {
    const rel = `.github/workflows/${name}`;
    const abs = join(wfDir, name);
    if (!statSync(abs).isFile()) continue;
    for (const { line, text } of extractWorkflowRunLines(readFileSync(abs, 'utf8'))) {
      if (INSTALL_LINE_RE.test(text)) continue;
      for (const m of text.matchAll(CAP_FLAG_RE)) {
        const flag = m[1] ?? '';
        const value = m[2] ?? '';
        if (!isCapDocumented(agentsLower, flag, value)) record({ workflow: rel, line, kind: 'ci-cap', gate: `--${flag} ${value}` });
      }
      for (const m of text.matchAll(SCRIPT_INVOCATION_RE)) {
        const script = m[1] ?? '';
        if (ENFORCEMENT_SCRIPT_RE.test(script) && !isScriptDocumented(agentsLower, script)) {
          record({ workflow: rel, line, kind: 'ci-script', gate: `npm run ${script}` });
        }
      }
      for (const m of text.matchAll(NODE_GATE_RE)) {
        const toolFile = m[1] ?? '';
        if (!isNodeToolDocumented(agentsLower, toolFile)) record({ workflow: rel, line, kind: 'ci-tool', gate: toolFile });
      }
      const shellCap = SHELL_CAP_RE.exec(text);
      if (shellCap?.[1] && shellCap[2] && SHELL_CAP_CTX_RE.test(text) && !hasWord(agentsLower, shellCap[2])) {
        record({ workflow: rel, line, kind: 'ci-shell-cap', gate: `shell-cap ${shellCap[1]}` });
      }
    }
  }
  return findings;
}

function unreadableReport(wallMs: number): CongruenceReport {
  return {
    ok: false,
    exitCode: 2,
    agentsBytes: 0,
    claudeShimValid: false,
    skillViolations: [],
    pathEscapes: [],
    undocumentedCiGates: [],
    wallMs,
    tokens: 0,
    costUsd: 0,
  };
}

/** Runs all four CANTRIP-03 checks deterministically against `options.repo`. */
export function lintRepo(options: LintOptions): { readonly report: CongruenceReport; readonly diagnostics: readonly string[] } {
  const t0 = performance.now();
  const maxRootBytes = options.maxRootBytes ?? DEFAULT_MAX_ROOT_BYTES;
  const maxShimBytes = options.maxShimBytes ?? DEFAULT_MAX_SHIM_BYTES;
  const maxSkillLines = options.maxSkillLines ?? DEFAULT_MAX_SKILL_LINES;
  const diagnostics: string[] = [];

  let repoRoot: string;
  try {
    repoRoot = realpathSync(resolve(options.repo));
    if (!statSync(repoRoot).isDirectory()) {
      diagnostics.push(`repo path is not a directory: ${options.repo}`);
      return { report: unreadableReport(Number((performance.now() - t0).toFixed(2))), diagnostics };
    }
  } catch (err) {
    diagnostics.push(`repo unreadable: ${err instanceof Error ? err.message : String(err)}`);
    return { report: unreadableReport(Number((performance.now() - t0).toFixed(2))), diagnostics };
  }

  loadRailLaw(repoRoot);

  const agentsPath = join(repoRoot, 'AGENTS.md');
  let agentsText = '';
  let agentsBytes = 0;
  let agentsOk = true;
  if (!existsSync(agentsPath) || !statSync(agentsPath).isFile()) {
    agentsOk = false;
    diagnostics.push('AGENTS.md is missing');
  } else {
    agentsText = readFileSync(agentsPath, 'utf8');
    agentsBytes = Buffer.byteLength(agentsText, 'utf8');
    if (agentsBytes === 0) {
      agentsOk = false;
      diagnostics.push('AGENTS.md is empty');
    } else if (agentsBytes > maxRootBytes) {
      agentsOk = false;
      diagnostics.push(`AGENTS.md is ${agentsBytes} B, exceeding maxRootBytes ${maxRootBytes} B`);
    }
  }

  let claudeShimValid = true;
  const claudePath = join(repoRoot, 'CLAUDE.md');
  const pathEscapes: PathEscape[] = agentsOk ? findPathEscapes(agentsText, agentsPath, 'AGENTS.md', repoRoot, false) : [];
  if (existsSync(claudePath) && statSync(claudePath).isFile()) {
    const claudeText = readFileSync(claudePath, 'utf8');
    const shim = checkClaudeShim(claudeText, agentsText, maxShimBytes);
    claudeShimValid = shim.valid;
    if (shim.reason !== null) diagnostics.push(shim.reason);
    pathEscapes.push(...findPathEscapes(claudeText, claudePath, 'CLAUDE.md', repoRoot, false));
  }

  const skillViolations: SkillViolation[] = [];
  for (const rel of collectSkillAndSpellFiles(repoRoot)) {
    const abs = join(repoRoot, rel);
    const text = readFileSync(abs, 'utf8');
    const lineCount = countLines(text);
    if (lineCount > maxSkillLines) {
      skillViolations.push({ file: rel, rule: 'skill/line-budget', detail: `${lineCount} lines exceeds max ${maxSkillLines}` });
    }
    const fmErr = validateYamlFrontmatter(text);
    if (fmErr !== null) skillViolations.push({ file: rel, rule: 'skill/frontmatter', detail: fmErr });
    pathEscapes.push(...findPathEscapes(text, abs, rel, repoRoot, true));
  }

  const undocumentedCiGates = scanWorkflowGates(repoRoot, agentsText);
  const ok = agentsOk && claudeShimValid && skillViolations.length === 0 && pathEscapes.length === 0 && undocumentedCiGates.length === 0;
  const report: CongruenceReport = {
    ok,
    exitCode: ok ? 0 : 1,
    agentsBytes,
    claudeShimValid,
    skillViolations,
    pathEscapes,
    undocumentedCiGates,
    wallMs: Number((performance.now() - t0).toFixed(2)),
    tokens: 0,
    costUsd: 0,
  };
  return { report, diagnostics };
}

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`--${name} must be a positive integer, got "${raw}"`);
  return n;
}

export function main(argv: readonly string[]): number {
  const t0 = performance.now();
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        repo: { type: 'string', default: '.' },
        'max-root-bytes': { type: 'string' },
        'max-shim-bytes': { type: 'string' },
        'max-skill-lines': { type: 'string' },
      },
    });
    const maxRootBytes = parsePositiveInt(values['max-root-bytes'], DEFAULT_MAX_ROOT_BYTES, 'max-root-bytes');
    const maxShimBytes = parsePositiveInt(values['max-shim-bytes'], DEFAULT_MAX_SHIM_BYTES, 'max-shim-bytes');
    const maxSkillLines = parsePositiveInt(values['max-skill-lines'], DEFAULT_MAX_SKILL_LINES, 'max-skill-lines');
    const { report, diagnostics } = lintRepo({ repo: values.repo, maxRootBytes, maxShimBytes, maxSkillLines });
    process.stdout.write(`${JSON.stringify(report)}\n`);
    for (const line of diagnostics) process.stderr.write(`congruence-lint: ${line}\n`);
    return report.exitCode;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stdout.write(`${JSON.stringify(unreadableReport(Number((performance.now() - t0).toFixed(2))))}\n`);
    process.stderr.write(`congruence-lint: ${msg}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
