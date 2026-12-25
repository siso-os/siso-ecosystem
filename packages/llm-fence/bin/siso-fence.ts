#!/usr/bin/env node
// siso-fence: CLI door for packages/llm-fence.
//   siso fence turn <input.json>    { instructions, question, untrusted, nonce? } -> fenced messages JSON (exit 0)
//   siso fence answer <input.json>  { answer, instead, rules: { nonce, system, secrets?, allowHosts?, evidence?, max? } }
//                                   -> { shown, verdict } (exit 0 shown, 1 refused, 2 usage/invalid input)
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { buildTurn, newNonce, parseNonce, release } from '../index.ts';
import type { GateRules, UntrustedLine } from '../index.ts';

const USAGE = 'usage: siso fence <turn|answer> <input.json>\n';
const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

function parseFacts(raw: unknown): Record<string, string | number | boolean | null> | null {
  if (!isRecord(raw)) return null;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean' && v !== null) return null;
    out[k] = v;
  }
  return out;
}

function parseUntrusted(raw: unknown): UntrustedLine[] | null {
  if (!Array.isArray(raw)) return null;
  const out: UntrustedLine[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item['text'] !== 'string') return null;
    if (item['from'] !== undefined && typeof item['from'] !== 'string') return null;
    const facts = item['facts'] === undefined ? undefined : parseFacts(item['facts']);
    if (item['facts'] !== undefined && facts === null) return null;
    out.push({
      text: item['text'],
      ...(typeof item['from'] === 'string' ? { from: item['from'] } : {}),
      ...(facts !== undefined && facts !== null ? { facts } : {}),
    });
  }
  return out;
}

function readInput(path: string | undefined, err: (s: string) => void): Record<string, unknown> | null {
  if (!path) { err(USAGE); return null; }
  let raw: unknown;
  try { raw = parseJson(readFileSync(path, 'utf8')); } catch (e) {
    err(`siso fence: ${e instanceof Error ? e.message : String(e)}\n`);
    return null;
  }
  if (!isRecord(raw)) { err('siso fence: input must be a JSON object\n'); return null; }
  return raw;
}

function parseGateRules(raw: unknown): GateRules | null {
  if (!isRecord(raw) || typeof raw['system'] !== 'string') return null;
  const nonce = parseNonce(raw['nonce']);
  if (!nonce.ok) return null;
  const secrets = raw['secrets'], allowHosts = raw['allowHosts'], evidence = raw['evidence'], max = raw['max'];
  if (secrets !== undefined && !isStringList(secrets)) return null;
  if (allowHosts !== undefined && !isStringList(allowHosts)) return null;
  if (evidence !== undefined && !isStringList(evidence)) return null;
  if (max !== undefined && (typeof max !== 'number' || !Number.isInteger(max) || max <= 0)) return null;
  return {
    nonce: nonce.value,
    system: raw['system'],
    ...(secrets !== undefined ? { secrets } : {}),
    ...(allowHosts !== undefined ? { allowHosts } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
    ...(max !== undefined ? { max } : {}),
  };
}

export function runFenceCli(
  argv: readonly string[],
  io: { readonly out: (s: string) => void; readonly err: (s: string) => void } = {
    out: (s) => void process.stdout.write(s),
    err: (s) => void process.stderr.write(s),
  },
): number {
  const [sub, file, extra] = argv;
  if (sub === '--help' || sub === '-h') { io.out(USAGE); return 0; }
  if (extra !== undefined || (sub !== 'turn' && sub !== 'answer')) { io.err(USAGE); return 2; }
  const input = readInput(file, io.err);
  if (input === null) return 2;
  if (sub === 'turn') {
    const instructions = input['instructions'], question = input['question'], untrusted = parseUntrusted(input['untrusted']);
    if (typeof instructions !== 'string' || typeof question !== 'string' || untrusted === null) {
      io.err('siso fence turn: needs string instructions, string question, and untrusted array\n');
      return 2;
    }
    const rawNonce = input['nonce'];
    const parsedNonce = rawNonce === undefined ? { ok: true as const, value: newNonce() } : parseNonce(rawNonce);
    if (!parsedNonce.ok) { io.err(`siso fence turn: ${parsedNonce.error}\n`); return 2; }
    io.out(`${JSON.stringify(buildTurn({ instructions, question, untrusted, nonce: parsedNonce.value }), null, 2)}\n`);
    return 0;
  }
  const answer = input['answer'], instead = input['instead'], rules = parseGateRules(input['rules']);
  if (typeof answer !== 'string' || typeof instead !== 'string' || rules === null) {
    io.err('siso fence answer: needs string answer, string instead, and valid rules object\n');
    return 2;
  }
  const result = release(answer, rules, instead);
  io.out(`${JSON.stringify(result, null, 2)}\n`);
  return result.verdict.ok ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = runFenceCli(process.argv.slice(2));
}
