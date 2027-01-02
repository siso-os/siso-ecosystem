// Compiler-Bound 15-Organ Business-OS UI Bank Contract (`siso-ui-bank`):
// Eliminates passive dead UI shelves by constraining frontend composition to 15 data-driven Lego organs
// bound to edg.json + brand.json and self-iterating strictly through k-monotone deflation + real-browser gates.
import { evaluateEvolutionCandidate, type EvalMetrics, type EvolutionDecision } from "../radar/evolve/index.ts";

export const CANONICAL_UI_ORGANS = [
  "RecordTable",
  "KanbanBoard",
  "EntityForm",
  "ApprovalDrawer",
  "MoneyLedgerTable",
  "KpiStrip",
  "BeforeAfterBar",
  "TimelineFeed",
  "CommandPalette",
  "AuthShell",
  "SettingsGrid",
  "AuditTrail",
  "MobileShell",
  "EmptyErrorStates",
  "PrintReceipt",
] as const;

export type UiOrganId = (typeof CANONICAL_UI_ORGANS)[number];

export interface OrganPromotionCandidate {
  readonly organ: UiOrganId;
  readonly version: string;
  readonly wcagContrastMin: number;
  readonly mobile390Pass: boolean;
  readonly desktop1280Pass: boolean;
  readonly ariaErrors: number;
  readonly metrics: EvalMetrics;
}

export interface OrganPromotionVerdict {
  readonly organ: UiOrganId;
  readonly admitted: boolean;
  readonly reason: string;
  readonly evolution: EvolutionDecision | null;
}

const MIN_WCAG_AA = 4.5;

export function evaluateOrganPromotion(baseline: EvalMetrics, candidate: OrganPromotionCandidate): OrganPromotionVerdict {
  if (!CANONICAL_UI_ORGANS.includes(candidate.organ)) {
    return { organ: candidate.organ, admitted: false, reason: "REJECT_UNKNOWN_ORGAN", evolution: null };
  }
  if (candidate.wcagContrastMin < MIN_WCAG_AA) {
    return { organ: candidate.organ, admitted: false, reason: `REJECT_WCAG_CONTRAST_${candidate.wcagContrastMin}`, evolution: null };
  }
  if (!candidate.mobile390Pass || !candidate.desktop1280Pass) {
    return { organ: candidate.organ, admitted: false, reason: "REJECT_VIEWPORT_CRUCIBLE_FAIL", evolution: null };
  }
  if (candidate.ariaErrors > 0) {
    return { organ: candidate.organ, admitted: false, reason: `REJECT_ARIA_ERRORS_${candidate.ariaErrors}`, evolution: null };
  }
  const evolution = evaluateEvolutionCandidate(baseline, candidate.metrics);
  return { organ: candidate.organ, admitted: evolution.admitted, reason: evolution.reason, evolution };
}
