// SPDX-License-Identifier: MIT
// Free-endpoint data wall: fails closed when sensitive, client, PII, or regulated data is routed to free or non-ZDR AI endpoints.
import type { Finding, Repo, Source } from './source.ts';
import { isShipped } from './source.ts';

export type DataClassification = 'public' | 'internal' | 'client' | 'pii' | 'regulated';

export interface EndpointPolicyInput {
  readonly endpoint: string;
  readonly model?: string;
  readonly classification: DataClassification;
  readonly zeroRetention?: boolean;
  readonly trainingOptOut?: boolean;
}

export interface FreeEndpointCheckResult {
  readonly check: 'free-endpoint-data-wall';
  readonly seen: number;
  readonly findings: readonly Finding[];
}

const LOCAL_HOST = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;
const FREE_MODEL_SUFFIX = /(?::free|-free)$/i;
const FREE_OR_TRAINING_HOST = /(?:api-inference\.huggingface\.co|router\.huggingface\.co|api\.deepseek\.com)/i;
const TIERED_EXTERNAL_HOST = /(?:openrouter\.ai|api\.groq\.com|api\.together\.xyz|generativelanguage\.googleapis\.com)/i;

/**
 * Runtime fail-closed data wall for AI/LLM egress.
 * Public data may use approved free endpoints. Any internal/client/PII/regulated data MUST target either
 * a local runtime or an endpoint with explicit `zeroRetention: true` and `trainingOptOut !== false`,
 * and is ALWAYS refused on free/public training tiers (`:free`, HF free inference, DeepSeek public API, etc.).
 */
export function assertEndpointDataWall(input: EndpointPolicyInput): void {
  const endpoint = input.endpoint.trim();
  const model = (input.model ?? '').trim();
  if (endpoint === '') throw new Error('Data wall blocked: empty AI endpoint');
  if (input.classification === 'public') return;

  if (input.trainingOptOut === false) {
    throw new Error(`Data wall blocked: trainingOptOut=false is forbidden for ${input.classification} data`);
  }
  if (FREE_MODEL_SUFFIX.test(model) || FREE_MODEL_SUFFIX.test(endpoint)) {
    throw new Error(`Data wall blocked: free-tier model "${model || endpoint}" cannot receive ${input.classification} data`);
  }
  if (FREE_OR_TRAINING_HOST.test(endpoint)) {
    throw new Error(`Data wall blocked: free/training-retention endpoint "${endpoint}" cannot receive ${input.classification} data`);
  }
  if (LOCAL_HOST.test(endpoint)) return;
  if (input.zeroRetention !== true) {
    const kind = TIERED_EXTERNAL_HOST.test(endpoint) ? 'unverified free/shared tier' : 'unverified external';
    throw new Error(
      `Data wall blocked: ${kind} AI endpoint "${endpoint}" requires explicit zeroRetention=true for ${input.classification} data`,
    );
  }
}

const ABOUT_CODE = new RegExp(
  String.raw`(?:openrouter\.ai|api-inference\.huggingface\.co|router\.huggingface\.co|api\.groq\.com|` +
    String.raw`api\.together\.xyz|api\.deepseek\.com|generativelanguage\.googleapis\.com|` +
    String.raw`:free\b|trainingOptOut|zeroDataRetention|zeroRetention|allowTraining)`,
  'i',
);

const FREE_ENDPOINT_LITERAL = new RegExp(
  String.raw`(?:openrouter\.ai[^\n'"\`]*:free|['"\`][^'"\`\n]*:free['"\`]|api-inference\.huggingface\.co|` +
    String.raw`router\.huggingface\.co|api\.deepseek\.com|api\.groq\.com|` +
    String.raw`api\.together\.xyz[^\n'"\`]*-Free|generativelanguage\.googleapis\.com)`,
  'gi',
);

const TRAINING_DISABLED = /\b(?:trainingOptOut|zeroDataRetention|zeroRetention|zdr)\s*:\s*false\b|\ballowTraining\s*:\s*true\b/g;

const SENSITIVE_CONTEXT = new RegExp(
  String.raw`\b(?:clientData|customerData|tenantData|patientData|pii|ssn|passport|salary|bankAccount|` +
    String.raw`creditCard|medicalRecord|regulated|confidential|gdpr|hipaa|personalData|clientPrompt|` +
    String.raw`customerPrompt|invoiceData|userEmail|customer\.email|client\.email)\b|` +
    String.raw`classification\s*:\s*['"](?:internal|client|pii|regulated)['"]`,
  'i',
);

const WALL_GUARD = /\b(?:assertEndpointDataWall|zeroRetention\s*:\s*true|zeroDataRetention\s*:\s*true|zdr\s*:\s*true)\b/;
const PUBLIC_ONLY = /\bclassification\s*:\s*['"]public['"]|\bonlyPublic\s*:\s*true\b/;

function scanSource(src: Source, findings: Finding[]): number {
  let seen = 0;

  for (const m of src.said.matchAll(TRAINING_DISABLED)) {
    seen++;
    findings.push({
      rule: 'ai-endpoint-training-enabled',
      file: src.path,
      line: src.lineOf(m.index),
      message: `AI endpoint config explicitly allows prompt retention/training (${m[0]})`,
      fix: 'Set `zeroRetention: true` and `trainingOptOut: true`, or guard calls with `assertEndpointDataWall()`.',
    });
  }

  for (const m of src.said.matchAll(FREE_ENDPOINT_LITERAL)) {
    seen++;
    const hit = m[0];
    const windowText = src.said.slice(Math.max(0, m.index - 1500), Math.min(src.said.length, m.index + 1500));
    if (!SENSITIVE_CONTEXT.test(windowText)) continue;
    if (PUBLIC_ONLY.test(windowText)) continue;
    // Always block :free, HF free inference, DeepSeek public API even if ZDR flag claimed; allow groq/gemini only with explicit ZDR.
    const hardFree = /:free\b|api-inference\.huggingface\.co|router\.huggingface\.co|api\.deepseek\.com|-Free\b/i.test(hit);
    if (!hardFree && WALL_GUARD.test(windowText)) continue;
    findings.push({
      rule: 'free-endpoint-sensitive-data',
      file: src.path,
      line: src.lineOf(m.index),
      message: `sensitive/client/PII context routed to free or non-ZDR AI endpoint (${hit})`,
      fix: 'Gate egress with `assertEndpointDataWall({ endpoint, model, classification, zeroRetention: true })` and use a ZDR or local runtime.',
    });
  }

  const taggedSensitive = /\bclassification\s*:\s*['"](?:client|pii|regulated)['"]/g;
  for (const m of src.said.matchAll(taggedSensitive)) {
    const windowText = src.said.slice(Math.max(0, m.index - 800), Math.min(src.said.length, m.index + 800));
    if (!/https?:\/\//i.test(windowText) || LOCAL_HOST.test(windowText)) continue;
    seen++;
    if (WALL_GUARD.test(windowText)) continue;
    findings.push({
      rule: 'ai-endpoint-unverified-zdr',
      file: src.path,
      line: src.lineOf(m.index),
      message: 'client/PII/regulated AI call targets an external endpoint without explicit zero-retention verification',
      fix: 'Require `zeroRetention: true` and validate with `assertEndpointDataWall()` before sending non-public payloads.',
    });
  }

  return seen;
}

const CONFIG_EXT = /\.(?:json|ya?ml|toml|env[\w.]*)$|(?:^|\/)\.env[\w.]*$/;

function scanConfigFile(file: string, text: string, findings: Finding[]): number {
  let seen = 0;
  if (!ABOUT_CODE.test(text)) return 0;
  for (const m of text.matchAll(TRAINING_DISABLED)) {
    seen++;
    findings.push({
      rule: 'ai-endpoint-training-enabled',
      file,
      line: text.slice(0, m.index).split('\n').length,
      message: `config disables AI training opt-out or zero data retention (${m[0]})`,
      fix: 'Enable zero data retention and training opt-out in AI endpoint configuration.',
    });
  }
  for (const m of text.matchAll(FREE_ENDPOINT_LITERAL)) {
    seen++;
    if (!SENSITIVE_CONTEXT.test(text) || PUBLIC_ONLY.test(text)) continue;
    const hardFree = /:free\b|api-inference\.huggingface\.co|router\.huggingface\.co|api\.deepseek\.com|-Free\b/i.test(m[0]);
    if (!hardFree && WALL_GUARD.test(text)) continue;
    findings.push({
      rule: 'free-endpoint-sensitive-data',
      file,
      line: text.slice(0, m.index).split('\n').length,
      message: `config routes sensitive/client workload to free or non-ZDR AI endpoint (${m[0]})`,
      fix: 'Use a zero-retention enterprise endpoint or local runtime for non-public data.',
    });
  }
  return seen;
}

/** Static scanner catching sensitive/client/PII data sent to free/training-retention AI endpoints. */
export function checkFreeEndpointDataWall(all: Repo): FreeEndpointCheckResult {
  const findings: Finding[] = [];
  let seen = 0;

  for (const src of all.sources(ABOUT_CODE)) {
    if (src.path === 'packages/security-os/free-endpoint-data-wall.ts') continue;
    seen += scanSource(src, findings);
  }
  for (const file of all.files) {
    if (!isShipped(file) || !CONFIG_EXT.test(file)) continue;
    if (file.startsWith('GOALS/') || file.startsWith('corpus/') || file.endsWith('package-lock.json')) continue;
    seen += scanConfigFile(file, all.text(file), findings);
  }

  return { check: 'free-endpoint-data-wall', seen, findings };
}
