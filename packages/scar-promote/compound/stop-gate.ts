// Stage 3b — Fail-closed Stop/Return gate.
// An agent's return is refused when it carries zero valid COMPOUND-PACKETs (prose-only), when any packet it carries is
// invalid, or — given an intake dir — when raw dossiers in that dir are still undistilled (not in DISTILL-LEDGER.jsonl).
// Wire it as a Claude Code Stop hook with `siso-compound stop-check --hook`: exit 2 blocks the stop and feeds the
// reasons back to the agent.
import { parseJson } from '../../contract/contract.api.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LEDGER_FILE, scanIntake } from './distill.ts';
import { extractPackets } from './schema.ts';
import { isRecord, parseJsonOrUndefined } from './util.ts';

export interface StopCheckOptions {
  readonly intakeDir?: string;
  readonly ledgerPath?: string;
  readonly maxListed?: number;
}

export interface StopVerdict {
  readonly ok: boolean;
  readonly reasons: readonly string[];
  readonly validPackets: number;
  readonly strandedFiles: readonly string[];
}

export function stopCheck(text: string, options: StopCheckOptions = {}): StopVerdict {
  const reasons: string[] = [];
  const { packets, errors, found } = extractPackets(text);
  if (found === 0) {
    reasons.push('NO_PACKET: return is prose-only — append a ```COMPOUND-PACKET fenced siso.compound-packet/1 JSON block');
  }
  reasons.push(...errors.map((error) => `INVALID_PACKET: ${error}`));
  if (found > 0 && packets.length === 0 && errors.length === 0) reasons.push('NO_VALID_PACKET: no packet validated');
  let strandedFiles: string[] = [];
  if (options.intakeDir !== undefined) {
    const scan = scanIntake(options.intakeDir, options.ledgerPath ?? join(options.intakeDir, LEDGER_FILE));
    strandedFiles = scan.files.filter((file) => !file.distilled).map((file) => file.path);
    if (strandedFiles.length > 0) {
      const max = options.maxListed ?? 10;
      const more = strandedFiles.length > max ? ` (+${strandedFiles.length - max} more)` : '';
      reasons.push(`UNDISTILLED_RAW: ${strandedFiles.length} raw dossier(s) not in the distill ledger: ${strandedFiles.slice(0, max).join(', ')}${more}`);
    }
  }
  return { ok: reasons.length === 0, reasons, validPackets: packets.length, strandedFiles };
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(isRecord)
    .map((part) => (part['type'] === 'text' && typeof part['text'] === 'string' ? part['text'] : ''))
    .join('\n');
}

/**
 * Resolve the agent's final message from Claude Code Stop-hook stdin JSON: `last_assistant_message` when present,
 * otherwise the last assistant turn in the `transcript_path` JSONL. Returns '' when nothing is found (fails closed).
 */
export function lastAssistantText(hookStdin: string): string {
  let input: unknown;
  try {
    input = parseJson(hookStdin);
  } catch {
    return '';
  }
  if (!isRecord(input)) return '';
  if (typeof input['last_assistant_message'] === 'string') return input['last_assistant_message'];
  const transcript = input['transcript_path'];
  if (typeof transcript !== 'string' || !existsSync(transcript)) return '';
  let last = '';
  for (const line of readFileSync(transcript, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    // a partial trailing line (the transcript is still being written) parses to undefined and is skipped
    const row = parseJsonOrUndefined(line);
    if (!isRecord(row) || row['type'] !== 'assistant' || !isRecord(row['message'])) continue;
    const text = textOf(row['message']['content']);
    if (text.trim() !== '') last = text;
  }
  return last;
}
