// Exemptions, visible and finite: // siso-exempt(<rule>): reason="<12+ chars>" expires=YYYY-MM-DD (<=90d, budget shrink-only).
import { isoDay } from '../../contract/contract.api.ts';
import type { Finding } from './types.ts';

const MAX_DAYS = 90, QUARANTINE_MAX_DAYS = 14, REASON_MIN = 12, SEE = 'packages/gates/v2/exemptions.ts';
const LEGACY_MARKERS = ['float-money:', 'secret-scan-ok:', 'capability-ok:', 'eslint-disable', 'oxlint-disable'] as const;
const UNEXEMPTIBLE_RULES: readonly string[] = ['ci-physics', 'v2/ci-physics', 'kit/workflow-unowned'];
export const isUnexemptibleRule = (rule: string): boolean => UNEXEMPTIBLE_RULES.some((u) => rule === u || rule.startsWith(`${u}/`));
const isQuarantineRule = (rule: string): boolean => rule === 'quarantine' || rule.startsWith('quarantine/');
export const DISABLED_MARKER = '\u0000siso-v2-disabled';
export interface Exemption { readonly file: string; readonly line: number; readonly rule: string; readonly reason: string; readonly expires: string }
const finding = (file: string, line: number, rule: string, message: string, fix: string): Finding =>
  ({ gate: 'exemptions', rule, file, line, message, fix, see: SEE, severity: 'error', kind: 'safety' });
const FORM = /siso-exempt\(([a-z0-9-]+(?:\/[a-z0-9-]+)?)\):\s*reason="([^"]*)"\s+expires=(\S+)/;
const OPENER = /^\s*(?:\/\/+|\/\*+|\*+)?[ \t]*/;
function commentStarts(line: string): string[] {
  const first = OPENER.exec(line);
  return first && line.trim() !== '' ? [line.slice(first[0].length)] : [];
}
export function scanExemptions(file: string, commentText: string, today: string): { valid: Exemption[]; findings: Finding[] } {
  const valid: Exemption[] = [], findings: Finding[] = [], todayMs = isoDay(today), lines = commentText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1, starts = commentStarts(lines[i] ?? '');
    for (const marker of LEGACY_MARKERS) if (starts.some((t) => t.startsWith(marker))) {
      findings.push(finding(file, n, 'exemptions/legacy-marker', `\`${marker}\` waives a finding silently: no reason, no expiry, no count.`,
        `replace it with // siso-exempt(<rule>): reason="<why, ${REASON_MIN}+ chars>" expires=YYYY-MM-DD (at most ${MAX_DAYS} days), and raise exemptions.max in a reviewed change.`));
    }
    const at = starts.find((t) => t.startsWith('siso-exempt'));
    if (at === undefined) continue;
    const m = FORM.exec(at);
    if (!m) {
      findings.push(finding(file, n, 'exemptions/malformed', 'a siso-exempt comment that does not parse exempts nothing.', 'write // siso-exempt(<rule>): reason="..." expires=YYYY-MM-DD.')); continue; }
    const [, rule = '', reason = '', expires = ''] = m, day = isoDay(expires);
    if (isUnexemptibleRule(rule)) {
      const msg = `${rule} is a structural CI physics law and cannot be waived with siso-exempt.`;
      const fix = 'fix the CI workflow or kit configuration; CI speed and isolation laws have no comment waiver.';
      findings.push(finding(file, n, 'exemptions/unexemptible', msg, fix));
      continue;
    }
    if (reason.trim().length < REASON_MIN) {
      findings.push(finding(file, n, 'exemptions/short-reason', `the reason "${reason}" is shorter than ${REASON_MIN} characters.`, 'say why the rule does not apply here, in a sentence.')); continue; }
    if (day === null) {
      findings.push(finding(file, n, 'exemptions/malformed', `expires=${expires} is not a calendar day.`, 'use expires=YYYY-MM-DD.')); continue; }
    if (todayMs !== null && day < todayMs) {
      findings.push(finding(file, n, 'exemptions/expired', `the exemption for ${rule} expired on ${expires}.`, 'fix the finding, or renew the exemption with a new reason in a reviewed change.')); continue; }
    if (todayMs !== null && isQuarantineRule(rule) && day - todayMs > QUARANTINE_MAX_DAYS * 86_400_000) {
      const msg = `quarantine exemption expires=${expires} exceeds the ${QUARANTINE_MAX_DAYS}-day flake quarantine cap.`;
      const fix = `set expires= at most ${QUARANTINE_MAX_DAYS} days out and fix or delete the flaky test instead of extending quarantine.`;
      findings.push(finding(file, n, 'exemptions/quarantine-too-long', msg, fix));
      continue;
    }
    if (todayMs !== null && day - todayMs > MAX_DAYS * 86_400_000) {
      findings.push(finding(file, n, 'exemptions/too-long', `expires=${expires} is more than ${MAX_DAYS} days away.`, `pick a date at most ${MAX_DAYS} days out; an exemption is a debt with a due date.`)); continue; }
    valid.push({ file, line: n, rule, reason, expires });
  }
  return { valid, findings };
}
export function applyExemptions(findings: readonly Finding[], valid: readonly Exemption[]): { kept: Finding[]; suppressed: Finding[] } {
  const kept: Finding[] = [], suppressed: Finding[] = [];
  for (const f of findings) {
    if (isUnexemptibleRule(f.rule) || isUnexemptibleRule(f.gate)) { kept.push(f); continue; }
    const hit = valid.some((e) => e.file === f.file && (e.rule === f.rule || e.rule === f.gate) && (e.line === f.line || e.line === f.line - 1));
    (hit ? suppressed : kept).push(f);
  }
  return { kept, suppressed };
}
export function budgetFindings(valid: readonly Exemption[], max: number, headMax: number | null, configFile: string): Finding[] {
  const out: Finding[] = [];
  if (valid.length > max) out.push(finding(configFile, 1, 'exemptions/over-budget', `${valid.length} siso-exempt comment(s) in the tree; exemptions.max allows ${max}.`,
    'fix findings instead of exempting them, or raise exemptions.max in a change a human reviews.'));
  if (headMax !== null && max > headMax) out.push(finding(configFile, 1, 'exemptions/max-raised', 
      `exemptions.max went from ${headMax} (HEAD) to ${max}; the budget only shrinks.`, `set it back to ${headMax} or lower.`));
  return out;
}
export function excludeFindings(exclude: readonly string[], headExclude: readonly string[] | null, configFile: string): Finding[] {
  if (headExclude === null) return [];
  return exclude.filter((g) => !headExclude.includes(g)).map((g) => finding(configFile, 1, 'config/exclude-grew',
    `exclude gained "${g}" against HEAD, which hides files from every gate.`, 'fix the findings in those files instead of excluding them.'));
}
