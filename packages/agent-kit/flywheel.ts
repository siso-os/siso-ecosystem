// flywheel: the privacy wall between a client repo and the global kit. A client sends learnings upstream (sanitized scars,
// gate improvements, eval-proven skills, anonymized metrics) only as a harvest bundle, which enters the global kit only when
// this gate passes on ONE materialized allowlist of plain files (zero symlinks, skipped dirs or unlisted payloads):
//   - no leak: rewrite-gates OSS leak scan (personal paths, emails, hosts, IPs, credential shapes, denylisted names,
//     plus caller's extra SHA-256 name digests) and contract secret table both find nothing (diagnostic paths redacted)
//   - no personal data: no phone / national id / email / address value (Vietnam Law 91/2025/QH15 + Decree 356/2025) and no phone-number shape
//   - every promoted skill carries a blinded-eval receipt (k >= 2, passK, distinct vendors; skillSha256 matches the bytes)
//   - every promoted scar or rule carries a planted fixture its own pattern catches, proving it stops the past mistake
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { findSecrets, isRecord, parseStrictJson, redact, sha256 } from '../contract/contract.api.ts';
import { finding, report, scanText } from '../rewrite-gates/index.ts';
import type { Finding, GateReport } from '../rewrite-gates/index.ts';
import { isPortableRel } from './sync.ts';
import { HARVEST_MANIFEST, HARVEST_SCHEMA, isOneOf } from './types.ts';
import { EVAL_RECEIPT_SCHEMA, legacyEvalProblems, verifyEvalReceipt } from './receipt.ts';

const GATE = 'agent-kit-harvest';
const hard = (code: string, at: string, message: string): Finding => finding(GATE, code, 'hard', at, message);

export type HarvestKind = 'skill' | 'scar' | 'rule' | 'gate' | 'metric' | 'vaccine';
export const HARVEST_KINDS: readonly HarvestKind[] = ['skill', 'scar', 'rule', 'gate', 'metric', 'vaccine'];

/** extraDenylist: SHA-256 digests of lowercased private tokens (client and person names) to refuse. */
export interface HarvestOptions { readonly extraDenylist?: readonly string[]; readonly strictReceipt?: boolean }

const FORBIDDEN_SEGMENTS = new Set(['.git', 'node_modules', '.out', '.next', 'dist', 'build', '.entire', '.claude-mem']);
const PII_KEYS = [String.raw`phone(?:_?number|Number)?`, 'mobile', String.raw`national_?id`, 'nationalId', 'cccd', 'cmnd',
  'passport', String.raw`e-?mail`, String.raw`home_?address`, 'homeAddress', 'address', 'dob', String.raw`date_?of_?birth`, 'dateOfBirth'].join('|');
const PII_FIELD = new RegExp(String.raw`\b(${PII_KEYS})\b["']?\s*[:=]\s*["']?([^"'\s,}\]]+)`, 'gi');
const PII_PLACEHOLDER = /^(?:<[^>]*>|\[redacted\]|redacted|\*+|null|none|n\/a|-|""|'')$/i;
const PHONE = /(?:\+84|\b0)[\s.-]?[35789]\d{2}[\s.-]?\d{3}[\s.-]?\d{3}\b/g;

const receiptProblems = (ev: unknown, skillBytes: Buffer | null, strict = false): string[] => {
  if (!isRecord(ev)) return ['missing blinded-eval receipt'];
  // A runner-made siso.eval-receipt/1 is re-verified in full (trials, verdicts, recomputed passRate/passK, SKILL bytes).
  if (ev['schema'] === EVAL_RECEIPT_SCHEMA) return verifyEvalReceipt(ev, skillBytes ?? Buffer.alloc(0)).map((p) => `${p.code}: ${p.detail}`);
  if (strict) return ['SCHEMA_MISMATCH: strict harvest requires a runner-produced siso.eval-receipt/1 (legacy summary refused)'];
  return legacyEvalProblems(ev, skillBytes);
};

/** Materializes every plain file inside `bundle` once using lstatSync: refuses symlinks, non-files and forbidden dirs. */
function materializeBundle(bundle: string, findings: Finding[]): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const walk = (absDir: string, relPrefix: string): void => {
    for (const name of readdirSync(absDir).toSorted()) {
      const rel = relPrefix === '' ? name : `${relPrefix}/${name}`;
      const abs = join(absDir, name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) findings.push(hard('HARVEST_SYMLINK', rel, 'symlinks are forbidden inside a harvest bundle'));
      else if (FORBIDDEN_SEGMENTS.has(name)) findings.push(hard('HARVEST_FORBIDDEN_DIR', rel, `forbidden directory/entry "${name}" in harvest bundle`));
      else if (st.isDirectory()) walk(abs, rel);
      else if (st.isFile()) files.set(rel, readFileSync(abs));
      else findings.push(hard('HARVEST_NON_REGULAR', rel, 'non-regular filesystem entry in harvest bundle'));
    }
  };
  walk(bundle, '');
  return files;
}

function getText(files: ReadonlyMap<string, Buffer>, rel: unknown, declared: Set<string>): { readonly text: string; readonly buf: Buffer } | null {
  if (typeof rel !== 'string' || !isPortableRel(rel)) return null;
  const buf = files.get(rel);
  if (buf === undefined || buf.includes(0)) return null;
  declared.add(rel);
  return { text: buf.toString('utf8'), buf };
}

function checkItem(
  files: ReadonlyMap<string, Buffer>, item: unknown, at: string, declared: Set<string>, findings: Finding[], strictReceipt = false,
): void {
  const bad = (code: string, message: string): void => { findings.push(hard(code, at, message)); };
  if (!isRecord(item)) { bad('HARVEST_BAD_ITEM', 'item is not an object'); return; }
  const kind = item['kind'];
  if (!isOneOf(HARVEST_KINDS, kind)) { bad('HARVEST_BAD_ITEM', `kind must be one of ${HARVEST_KINDS.join(' | ')}`); return; }
  const target = getText(files, item['path'], declared);
  if (target === null) bad('HARVEST_MISSING_FILE', 'path is not a scanned text file inside the bundle');
  if (kind === 'skill') {
    const fromFile = item['blindedEvalPath'] === undefined ? null : getText(files, item['blindedEvalPath'], declared);
    const parsed = fromFile === null ? null : parseStrictJson(fromFile.text);
    const receipt = parsed?.ok === true ? parsed.value : item['blindedEval'];
    for (const p of receiptProblems(receipt, target?.buf ?? null, strictReceipt)) bad('SKILL_EVAL_INVALID', p);
  }
  if (kind === 'vaccine' && target !== null) {
    const parsed = parseStrictJson(target.text);
    const v = parsed.ok && isRecord(parsed.value) ? parsed.value : null;
    const pat = typeof v?.['pattern'] === 'string' ? v['pattern'] : '', flags = typeof v?.['flags'] === 'string' ? v['flags'] : '';
    const broken = typeof v?.['brokenFixture'] === 'string' ? v['brokenFixture'] : '';
    const fixed = typeof v?.['fixedFixture'] === 'string' ? v['fixedFixture'] : '';
    if (v?.['schema'] !== 'siso.scar-vaccine/1' || pat === '' || broken === '' || fixed === '' || broken === fixed) {
      bad('VACCINE_INVALID', 'vaccine requires siso.scar-vaccine/1 with pattern and distinct brokenFixture/fixedFixture');
      return;
    }
    if (!/^[imsu]*$/.test(flags)) { bad('VACCINE_BAD_FLAGS', 'vaccine flags must be stateless [imsu] only'); return; }
    let re: RegExp | null = null;
    try { re = new RegExp(pat, flags); } catch (e) { bad('BAD_PATTERN', `vaccine pattern error (${e instanceof Error ? e.message : 'err'})`); }
    if (re !== null && !re.test(broken)) bad('FIXTURE_NOT_CAUGHT', 'vaccine pattern did not catch brokenFixture');
    if (re !== null && re.test(fixed)) bad('VACCINE_FALSE_POSITIVE', 'vaccine pattern matched fixedFixture');
  }
  if (kind === 'scar' || kind === 'rule' || kind === 'gate') {
    const fx = item['plantedFixture'];
    const fixture = isRecord(fx) ? getText(files, fx['path'], declared) : null;
    const why = `${kind} must carry a non-empty plantedFixture file proving it catches the past mistake`;
    if (fixture === null || fixture.text.trim() === '') { bad('NO_PLANTED_FIXTURE', why); return; }
    if (kind === 'gate') return;
    const pattern = item['pattern'];
    if (typeof pattern !== 'string' || pattern === '') { bad('NO_PATTERN', `${kind} must carry the pattern its fixture proves`); return; }
    let re: RegExp | null = null;
    try { re = new RegExp(pattern, 'm'); } catch (e) { bad('BAD_PATTERN', `pattern does not compile (${e instanceof Error ? e.message : 'error'})`); }
    if (re !== null && (re.test('') || re.test('export const clean = 1;\n'))) bad('TAUTOLOGY_PATTERN', 'pattern matches empty or clean code: proves nothing');
    else if (re !== null && !re.test(fixture.text)) bad('FIXTURE_NOT_CAUGHT', 'the planted fixture does not trip the pattern: the scar proves nothing');
  }
}

/** Hard-gates a candidate upstream bundle. Scans and validates one immutable file map: zero symlinks, zero skipped dirs. */
export function checkHarvestBundle(bundleDir: string, opts: HarvestOptions = {}): GateReport {
  const bundle = resolve(bundleDir);
  if (!existsSync(bundle) || lstatSync(bundle).isSymbolicLink() || !lstatSync(bundle).isDirectory()) {
    return report(GATE, [hard('HARVEST_NOT_A_DIR', 'bundle', 'bundle is not a plain directory')], { files: 0, items: 0 });
  }
  const findings: Finding[] = [];
  const files = materializeBundle(bundle, findings);
  const scanOpts = opts.extraDenylist === undefined ? {} : { extraDenylist: opts.extraDenylist };
  for (const [rel, buf] of files) {
    for (const f of scanText('(path)', rel, scanOpts)) {
      findings.push(finding(GATE, `LEAK_${f.code}`, f.severity, `bundle-entry#${sha256(rel).slice(0, 8)}`, 'filename matched leak policy (name redacted)'));
    }
    if (buf.includes(0)) { findings.push(hard('HARVEST_BINARY', rel, 'binary file: a bundle is reviewable text only')); continue; }
    const text = buf.toString('utf8');
    for (const f of scanText(rel, text, scanOpts)) findings.push(finding(GATE, `LEAK_${f.code}`, f.severity, f.subject, f.message));
    for (const s of findSecrets(text)) findings.push(hard('SECRET', rel, `${s.what} (${redact(s.match)})`));
    for (const [i, line] of text.split('\n').entries()) {
      const at = `${rel}:${i + 1}`;
      const pii = [...line.matchAll(PII_FIELD)].filter((m) => !PII_PLACEHOLDER.test(m[2] ?? ''));
      for (const m of pii) findings.push(hard('PII_FIELD', at, `${(m[1] ?? '').toLowerCase()} value present (withheld)`));
      for (const m of line.matchAll(PHONE)) findings.push(hard('PII_PHONE', at, `phone-number shape (${m[0].length} digits, withheld)`));
    }
  }
  const declared = new Set<string>([HARVEST_MANIFEST]);
  const manifestBuf = files.get(HARVEST_MANIFEST);
  let items = 0;
  if (manifestBuf === undefined || manifestBuf.includes(0)) {
    findings.push(hard('HARVEST_MANIFEST_MISSING', HARVEST_MANIFEST, 'bundle has no manifest'));
  } else {
    const parsed = parseStrictJson(manifestBuf.toString('utf8'));
    const m = parsed.ok ? parsed.value : null;
    if (!isRecord(m) || m['schema'] !== HARVEST_SCHEMA || !Array.isArray(m['items'])) {
      findings.push(hard('HARVEST_MANIFEST_INVALID', HARVEST_MANIFEST, `expected { schema: "${HARVEST_SCHEMA}", items: [...] }`));
    } else {
      const list: readonly unknown[] = m['items'];
      items = list.length;
      if (items === 0) findings.push(hard('HARVEST_EMPTY', HARVEST_MANIFEST, 'bundle promotes nothing'));
      for (const [i, item] of list.entries()) checkItem(files, item, `${HARVEST_MANIFEST}#items[${i}]`, declared, findings, opts.strictReceipt === true);
      for (const rel of files.keys()) if (!declared.has(rel)) findings.push(hard('HARVEST_UNLISTED_FILE', rel, 'file in bundle is not in harvest.json'));
    }
  }
  return report(GATE, findings, { files: files.size, items });
}
