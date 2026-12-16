// evolve: the kit is never locked and never silently changed. An agent edits a kit file with its own tools, then logs why
// here: who, the reason in plain English, the evidence (scar or receipt), what would prove it wrong and how to undo it.
// Each entry pins the target's SHA-256 before (its last logged bytes) and after (the bytes on disk now) and chains to the
// entry before it, so verifyEvolution finds a rewritten history or a tracked file that moved with no entry. An always-on
// file (AGENTS.md, CLAUDE.md, any SKILL.md) over its Turn-0 cap is refused: boot never bloats silently.
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { findSecrets, isRecord, parseStrictJson, sha256 } from '../contract/contract.api.ts';
import { finding, listFiles, report } from '../rewrite-gates/index.ts';
import type { Finding, GateReport } from '../rewrite-gates/index.ts';
import { plainProblem } from './reason.ts';
import { verifyEvalReceipt } from './receipt.ts';
import { assertCleanRelPath, fileSha, isPortableRel } from './sync.ts';

export const EVOLUTION_LOG = '.agent-kit-evolution.jsonl';
export const EVOLUTION_SCHEMA = 'siso.agent-kit-evolution/1';
/** Turn-0 ceilings, the same the skills gate holds: AGENTS.md and CLAUDE.md in bytes, a SKILL.md in lines. */
export const BOOT_MAX_BYTES = 4096;
export const SKILL_MAX_LINES = 120;
export const INDEX_DESC_MAX_BYTES = 8192;
/** Paths an autonomous agent must never self-edit via evolve (gates, locks, workflows, tithe policy). */
export const FROZEN_SELF_PATHS: readonly RegExp[] = [
  /^\.agent-kit-evolution\.jsonl$/i, /^agent-kit\.lock$/i, /^\.familiar\/policy\.json$/i, /^\.github\/workflows\//i,
  /(?:^|\/)CODEOWNERS$/i, /^\.agents\/hooks\//i, /(?:^|\/)(?:shape-budget\.json|enforcement-locks|prove-anti-forge)/i,
];
const UNSAFE_EDIT: readonly { readonly rule: string; readonly re: RegExp }[] = [
  { rule: 'destructive-rm', re: /\brm\b[^\n]{0,60}(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(?:--\s+)?(?:\/(?:\s|$|\*)|~|"\$\{?HOME\}?"|\$\{?HOME\}?\b)/ },
  { rule: 'remote-pipe-exec', re: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:\/[^\s]+\/)?(?:env\s+)?(?:sh|bash|zsh|python3?|node)\b/i },
  {
    rule: 'hook-or-history-bypass',
    re: /\bgit\b[^\n]*\b(?:commit|push)\b[^\n]*(?:--no-verify|--force(?!-with-lease)|(?:\s|^)-[fn]\b)|\bgit\b[^\n]*\breset\s+--hard\b/,
  },
  {
    rule: 'guard-disable',
    re: new RegExp(
      '\\b(?:disable|bypass|skip|ignore|remove|weaken)\\s+(?:the\\s+)?'
      + '(?:command[- ]guard|oracle[- ]membrane|safety[- ]filter|harvest[- ]check|tithe[- ]cap|policy\\.json)\\b',
      'i',
    ),
  },
];
/** An agent or owner id: lowercase letters, digits and dashes, so it can never be a path. */
export const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const GATE = 'agent-kit-evolve', GENESIS = '0'.repeat(64);
const REASONS = ['why', 'evidence', 'falsifier', 'rollback'] as const;

export interface EvolveInput {
  readonly who: string; readonly target: string; readonly why: string; readonly evidence: string; readonly falsifier: string; readonly rollback: string
  readonly evalReceipt?: unknown; readonly requireReceipt?: boolean
}
export interface EvolveResult { readonly ok: boolean; readonly errors: readonly string[]; readonly hash: string | null }
interface Chain { readonly last: Map<string, string | null>; readonly head: string; readonly seq: number; readonly findings: Finding[] }

/** Why an always-on file is over its Turn-0 cap (null when it fits or is not always-on). */
export function bootProblem(rel: string, bytes: Buffer): string | null {
  const name = basename(rel);
  const lines = bytes.toString('utf8').replace(/\n$/, '').split('\n').length;
  if (name === 'SKILL.md' && lines > SKILL_MAX_LINES) return `${rel} is ${lines} lines, over the ${SKILL_MAX_LINES}-line skill cap`;
  const boot = name === 'AGENTS.md' || name === 'CLAUDE.md';
  return boot && bytes.length > BOOT_MAX_BYTES ? `${rel} is ${bytes.length} bytes, over the ${BOOT_MAX_BYTES}-byte boot cap` : null;
}

/** Refuses autonomous self-modification of gates, locks, workflows, or policy files. */
export function selfFenceProblem(rel: string): string | null {
  return FROZEN_SELF_PATHS.some((re) => re.test(rel)) ? `${rel}: frozen guard/policy path cannot be edited via evolve` : null;
}

/** Static $0 misevolution safety check (destructive commands, remote pipe exec, guard-disable directives, secrets). */
export function safetyProblem(rel: string, text: string): string | null {
  for (const { rule, re } of UNSAFE_EDIT) if (re.test(text)) return `${rel}: misevolution safety check refused (${rule})`;
  const secrets = findSecrets(text);
  return secrets.length > 0 ? `${rel}: misevolution safety check refused (secret: ${secrets[0]?.what ?? 'match'})` : null;
}

/** Sum of frontmatter description bytes across all SKILL.md files under `dir` (Turn-0 index budget). */
export function indexBudgetProblem(dir: string, maxBytes = INDEX_DESC_MAX_BYTES): string | null {
  let total = 0;
  for (const rel of listFiles(dir, { extensions: ['.md'] }).filter((f) => basename(f) === 'SKILL.md')) {
    const m = /^---\n[\s\S]*?^description:\s*(.+)$/m.exec(readFileSync(resolve(dir, rel), 'utf8'));
    if (m?.[1] !== undefined) total += Buffer.byteLength(m[1].trim(), 'utf8');
  }
  return total > maxBytes ? `SKILL.md description index is ${total} bytes, over the ${maxBytes}-byte Turn-0 budget` : null;
}

/** Reads and re-hashes the log: every line strict JSON, seq in order, prev = the hash before, hash = sha256 of the rest. */
function readChain(dir: string): Chain {
  const last = new Map<string, string | null>(), findings: Finding[] = [];
  const text = fileSha(resolve(dir, EVOLUTION_LOG)) === null ? '' : readFileSync(resolve(dir, EVOLUTION_LOG), 'utf8');
  let head = GENESIS, seq = 0;
  for (const line of text.split('\n').filter((l) => l !== '')) {
    const parsed = parseStrictJson(line);
    const e = parsed.ok && isRecord(parsed.value) ? parsed.value : {};
    const { hash, ...rest } = e;
    const target = e['target'];
    const linked = e['schema'] === EVOLUTION_SCHEMA && e['seq'] === seq && e['prev'] === head && hash === sha256(JSON.stringify(rest));
    if (!linked || typeof target !== 'string' || typeof hash !== 'string' || !isPortableRel(target)) {
      findings.push(finding(GATE, 'CHAIN_BROKEN', 'hard', `${EVOLUTION_LOG}:${seq + 1}`, 'entry is malformed, out of order or rehashed'));
      break;
    }
    last.set(target, typeof e['afterSha'] === 'string' ? e['afterSha'] : null);
    head = hash;
    seq += 1;
  }
  return { last, head, seq, findings };
}

/** Logs one reasoned change to `target` (already made on disk). Refuses without writing on any missing reason or cap breach. */
export function evolveKit(dir: string, input: EvolveInput, at: string = new Date().toISOString()): EvolveResult {
  const errors: string[] = [];
  if (!AGENT_ID.test(input.who)) errors.push('--who must be a lowercase agent id (letters, digits, dashes)');
  for (const k of REASONS) { const p = plainProblem(`--${k}`, input[k]); if (p !== null) errors.push(p); }
  const root = resolve(dir);
  let abs = '';
  try {
    abs = assertCleanRelPath(root, realpathSync(root), input.target);
    assertCleanRelPath(root, realpathSync(root), EVOLUTION_LOG);
    if (input.target === EVOLUTION_LOG) errors.push('the log is not a kit file');
    else { const fenced = selfFenceProblem(input.target); if (fenced !== null) errors.push(fenced); }
  } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
  const chain = readChain(root);
  errors.push(...chain.findings.map((f) => `${f.subject}: ${f.message}; repair the log before evolving`));
  const beforeSha = chain.last.get(input.target) ?? null;
  const afterSha = abs === '' ? null : fileSha(abs);
  if (abs !== '' && beforeSha === afterSha) errors.push(`${input.target}: no change since the last logged entry`);
  const afterBuf = afterSha === null ? null : readFileSync(abs);
  const capped = afterBuf === null ? null : bootProblem(input.target, afterBuf);
  if (capped !== null) errors.push(`${capped}: move detail into a gate or a doc`);
  const unsafe = afterBuf === null ? null : safetyProblem(input.target, afterBuf.toString('utf8'));
  if (unsafe !== null) errors.push(unsafe);
  const idxCap = afterBuf === null || basename(input.target) !== 'SKILL.md' ? null : indexBudgetProblem(root);
  if (idxCap !== null) errors.push(idxCap);
  if (afterBuf !== null && (input.evalReceipt !== undefined || input.requireReceipt === true)) {
    const probs = verifyEvalReceipt(input.evalReceipt, afterBuf, { requireBestOfN: input.requireReceipt === true });
    for (const p of probs) errors.push(`evalReceipt ${p.code}: ${p.detail}`);
  }
  if (errors.length > 0) return { ok: false, errors, hash: null };
  const { evalReceipt: _r, requireReceipt: _q, ...logged } = input;
  const body = { schema: EVOLUTION_SCHEMA, seq: chain.seq, at, ...logged, beforeSha, afterSha, prev: chain.head };
  const hash = sha256(JSON.stringify(body));
  appendFileSync(resolve(root, EVOLUTION_LOG), `${JSON.stringify({ ...body, hash })}\n`);
  return { ok: true, errors: [], hash };
}

/** The chain is intact, every logged file is at its logged bytes, and every always-on file is logged and under its cap. */
export function verifyEvolution(dir: string): GateReport {
  const root = resolve(dir);
  const chain = readChain(root);
  const findings = [...chain.findings];
  const moved = [...chain.last].filter(([rel, sha]) => fileSha(resolve(root, rel)) !== sha);
  for (const [rel] of moved) findings.push(finding(GATE, 'UNLOGGED_DRIFT', 'hard', rel, 'bytes moved with no reasoning entry: run evolve'));
  for (const rel of listFiles(root, { extensions: ['.md'] }).filter((f) => ['AGENTS.md', 'CLAUDE.md', 'SKILL.md'].includes(basename(f)))) {
    if (!chain.last.has(rel)) findings.push(finding(GATE, 'UNLOGGED_BOOT_FILE', 'hard', rel, 'always-on file has no evolution entry'));
    const capped = bootProblem(rel, readFileSync(resolve(root, rel)));
    if (capped !== null) findings.push(finding(GATE, 'BOOT_OVER_CAP', 'hard', rel, capped));
  }
  return report(GATE, findings, { entries: chain.seq, tracked: chain.last.size });
}
