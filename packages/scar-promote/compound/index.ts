// Front door for @siso/compound: library re-exports + a pure, testable CLI (`runCli` returns code/stdout/stderr).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { distill } from './distill.ts';
import type { DistillationPlan, Metrics } from './distill.ts';
import { promote } from './promote.ts';
import type { PromotionReceipt } from './promote.ts';
import { extractPackets, parsePacket } from './schema.ts';
import { lastAssistantText, stopCheck } from './stop-gate.ts';
import { atomicWrite, prettyJson, sha256 } from './util.ts';

export { PACKET_SCHEMA, extractPackets, parsePacket, validatePacket } from './schema.ts';
export type { Bead, BenchSample, CompoundPacket, CorpusAtom, Idea, Importance, ParseResult, Priority, SelfIteration } from './schema.ts';
export { LEDGER_FILE, PLAN_SCHEMA, THRESHOLDS, distill, extractClaims, loadKnowledge, readLedger, scanIntake } from './distill.ts';
export type { BucketRow, DistillationPlan, DistillOptions, IntakeFile, Metrics, PlanRow, Verdict } from './distill.ts';
export { BEADS_REL, BENCH_REL, DISCOVERIES_REL, IMPROVEMENT_REL, promote } from './promote.ts';
export type { PromoteOptions, PromotionReceipt, RawInput } from './promote.ts';
export { lastAssistantText, stopCheck } from './stop-gate.ts';
export type { StopCheckOptions, StopVerdict } from './stop-gate.ts';
export { canonicalJson, findLeaks, sha256 } from './util.ts';

export interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliIo {
  readonly readStdin: () => string;
  readonly nowUtc: () => string;
}

const USAGE = `siso-compound — 3-stage information refinery (capture -> distill -> promote)

  siso-compound scan <intakeDir> [--ledger <file>] [--json]
  siso-compound distill <intakeDir> --corpus <dir> --beads <file> [--adr <dir>] [--invariants <file>]
                        [--ledger <file>] [--out <plan.json>] [--redact] [--depth <n>] [--json]
  siso-compound promote <packet.json|agent-return.md> --repo <dir> [--raw <file>]... [--ledger <file>] [--now <utc>]
  siso-compound stop-check <file|-> [--intake <dir>] [--ledger <file>] [--hook]

Exit codes: 0 ok, 1 usage/IO error, 2 gate refused (stop-check / invalid packet).`;

interface Args {
  readonly positional: string[];
  readonly flags: Map<string, string[]>;
}

const BOOLEAN_FLAGS = new Set(['json', 'redact', 'hook', 'help']);

function parseArgs(argv: readonly string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const value = BOOLEAN_FLAGS.has(name) ? 'true' : (argv[i + 1] ?? '');
    if (!BOOLEAN_FLAGS.has(name)) i += 1;
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return { positional, flags };
}

function flag(args: Args, name: string): string | undefined {
  const values = args.flags.get(name);
  return values === undefined ? undefined : values.at(-1);
}

function pct(ratio: number): string {
  return `${(ratio * 100).toFixed(2)}%`;
}

export function formatMetrics(m: Metrics): string {
  const v = m.verdicts;
  return [
    `files              ${m.files} (raw ${m.rawFiles}, code ${m.codeFiles})`,
    `bytes              ${m.totalBytes} total / ${m.rawBytes} raw (${(m.rawBytes / 1024).toFixed(1)} KB) / ${m.proseBytes} prose`,
    `est input tokens   ${m.estInputTokens} (bytes/4 over raw files)`,
    `undistilled raw    ${m.undistilledRawFiles} files / ${m.undistilledRawBytes} bytes`,
    `stranded raw       ${pct(m.strandedRawRatio)}   stranded prose ${pct(m.strandedProseRatio)}`,
    `claims extracted   ${m.claims}`,
    `verdicts           DUPLICATE ${v.DUPLICATE} | REINVENTION ${v.REINVENTION} | SUPERSEDES ${v.SUPERSEDES} | REINVENTS_TOMBSTONE ${v.REINVENTS_TOMBSTONE}`
      + ` | RELATED ${v.RELATED} | NOVEL ${v.NOVEL}`,
    `redundancy ratio   ${pct(m.redundancyRatio)}`,
    `verified promoted  ${m.verifiedPromotions}   TYR ${m.tyr} promoted/k-token   packets ${m.packetsFound}`,
    `beads              open ${m.beadsOpen} / closed ${m.beadsClosed}`,
  ].join('\n');
}

function cmdScan(args: Args): CliResult {
  const dir = args.positional[1];
  if (dir === undefined) return { code: 1, stdout: '', stderr: `scan: missing <intakeDir>\n${USAGE}\n` };
  const intake = resolve(dir);
  const ledger = flag(args, 'ledger');
  const plan = distill(intake, { redact: true, ...(ledger === undefined ? {} : { ledgerPath: resolve(ledger) }) });
  if (flag(args, 'json') !== undefined) return { code: 0, stdout: prettyJson({ metrics: plan.metrics, buckets: plan.buckets }), stderr: '' };
  const top = plan.buckets.slice(0, 7).map((b) => `  ${String(b.strandedTokens).padStart(8)} tok stranded  ${b.files} files  ${b.bucket}`);
  return { code: 0, stdout: `${formatMetrics(plan.metrics)}\ntop stranded buckets:\n${top.join('\n')}\n`, stderr: '' };
}

function cmdDistill(args: Args): CliResult {
  const dir = args.positional[1];
  const corpus = flag(args, 'corpus');
  const beads = flag(args, 'beads');
  if (dir === undefined || corpus === undefined || beads === undefined) {
    return { code: 1, stdout: '', stderr: `distill: needs <intakeDir> --corpus <dir> --beads <file>\n${USAGE}\n` };
  }
  const opt = (name: string): string | undefined => {
    const value = flag(args, name);
    return value === undefined ? undefined : resolve(value);
  };
  const adr = opt('adr');
  const invariants = opt('invariants');
  const ledger = opt('ledger');
  const depth = flag(args, 'depth');
  const plan: DistillationPlan = distill(resolve(dir), {
    corpusDir: resolve(corpus), beadsFile: resolve(beads), redact: flag(args, 'redact') !== undefined,
    ...(adr === undefined ? {} : { adrDir: adr }),
    ...(invariants === undefined ? {} : { invariantsFile: invariants }),
    ...(ledger === undefined ? {} : { ledgerPath: ledger }),
    ...(depth === undefined ? {} : { bucketDepth: Number.parseInt(depth, 10) }),
  });
  const out = opt('out');
  if (out !== undefined) atomicWrite(out, prettyJson(plan));
  if (flag(args, 'json') !== undefined && out === undefined) return { code: 0, stdout: prettyJson(plan), stderr: '' };
  const k = plan.knowledge;
  const known = `knowledge          corpus ${k['corpus'] ?? 0} | beads ${k['beads'] ?? 0} | adr ${k['adr'] ?? 0} | invariants ${k['invariants'] ?? 0}`;
  const tail = out === undefined ? '' : `\nplan written       ${plan.rows.length} rows -> ${flag(args, 'out') ?? ''}`;
  return { code: 0, stdout: `${formatMetrics(plan.metrics)}\n${known}\nplanSha256         ${plan.planSha256}${tail}\n`, stderr: '' };
}

function cmdPromote(args: Args, io: CliIo): CliResult {
  const file = args.positional[1];
  const repo = flag(args, 'repo');
  if (file === undefined || repo === undefined) return { code: 1, stdout: '', stderr: `promote: needs <packet.json> --repo <dir>\n${USAGE}\n` };
  const text = readFileSync(resolve(file), 'utf8');
  const direct = parsePacket(text);
  const extracted = direct.ok ? { packets: [direct.packet], errors: [] as string[] } : extractPackets(text);
  const errors = direct.ok ? [] : extracted.packets.length === 0 && extracted.errors.length === 0 ? direct.errors : extracted.errors;
  if (errors.length > 0 || extracted.packets.length === 0) {
    return { code: 2, stdout: '', stderr: `promote refused:\n  ${errors.join('\n  ')}\n` };
  }
  const raw = (args.flags.get('raw') ?? []).map((path) => ({ path: resolve(path), sha256: sha256(readFileSync(resolve(path))) }));
  const ledger = flag(args, 'ledger');
  const receipts: PromotionReceipt[] = extracted.packets.map((packet) =>
    promote(packet, resolve(repo), { nowUtc: flag(args, 'now') ?? io.nowUtc(), raw, ...(ledger === undefined ? {} : { ledgerPath: resolve(ledger) }) }));
  const failed = receipts.filter((receipt) => !receipt.ok);
  return { code: failed.length > 0 ? 2 : 0, stdout: prettyJson(receipts), stderr: failed.flatMap((r) => r.errors).join('\n') };
}

function cmdStopCheck(args: Args, io: CliIo): CliResult {
  const hook = flag(args, 'hook') !== undefined;
  const file = args.positional[1];
  if (!hook && file === undefined) return { code: 1, stdout: '', stderr: `stop-check: missing <file|->\n${USAGE}\n` };
  const raw = hook || file === '-' ? io.readStdin() : readFileSync(resolve(file ?? ''), 'utf8');
  const text = hook ? lastAssistantText(raw) : raw;
  const intake = flag(args, 'intake');
  const ledger = flag(args, 'ledger');
  const verdict = stopCheck(text, {
    ...(intake === undefined ? {} : { intakeDir: resolve(intake) }),
    ...(ledger === undefined ? {} : { ledgerPath: resolve(ledger) }),
  });
  if (verdict.ok) return { code: 0, stdout: `stop-check PASS: ${verdict.validPackets} valid COMPOUND-PACKET(s)\n`, stderr: '' };
  return { code: 2, stdout: '', stderr: `stop-check FAIL (fail-closed):\n  ${verdict.reasons.join('\n  ')}\n` };
}

export function runCli(argv: readonly string[], io: CliIo): CliResult {
  const args = parseArgs(argv);
  const command = args.positional[0];
  try {
    if (command === 'scan') return cmdScan(args);
    if (command === 'distill') return cmdDistill(args);
    if (command === 'promote') return cmdPromote(args, io);
    if (command === 'stop-check') return cmdStopCheck(args, io);
    if (command === undefined || command === 'help' || flag(args, 'help') !== undefined) return { code: 0, stdout: `${USAGE}\n`, stderr: '' };
    return { code: 1, stdout: '', stderr: `unknown command "${command}"\n${USAGE}\n` };
  } catch (error: unknown) {
    return { code: 1, stdout: '', stderr: `siso-compound ${command}: ${error instanceof Error ? error.message : String(error)}\n` };
  }
}

