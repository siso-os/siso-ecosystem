// Trust tier from the check result: hard = error findings the baseline does not hold, soft = warnings. Raw size never
// moves the tier. The baseline is a regression guard, not a grade (audit G2, K1): debt it holds still counts here, so
// a repo with baselined errors can never read "T3: every gate clean". baselinedHard caps the tier at T1, or T0 once
// new plus baselined hard findings pass t1MaxHard; baselinedSoft counts as soft. Omitted, both are 0 (old behaviour).
const TIERS = ['T0', 'T1', 'T2', 'T3'] as const;
export type Tier = (typeof TIERS)[number];

export interface TierInput {
  readonly files: number;
  /** Error findings the baseline does not hold (new debt: the regression check). */
  readonly hard: number;
  readonly soft: number;
  /** Error findings the baseline holds (old debt). Never a pass: it caps the tier. */
  readonly baselinedHard?: number;
  /** Warning findings the baseline holds. */
  readonly baselinedSoft?: number;
}

export interface TierLimits {
  readonly t2MaxSoft: number;
  readonly t1MaxHard: number;
  readonly t1MaxSoft: number;
}

const DEFAULT_LIMITS: TierLimits = { t2MaxSoft: 5, t1MaxHard: 3, t1MaxSoft: 20 };

export function trustTier(
  { files, hard, soft: newSoft, baselinedHard = 0, baselinedSoft = 0 }: TierInput,
  limits: TierLimits = DEFAULT_LIMITS,
): { tier: Tier; reason: string } {
  if (files === 0) return { tier: 'T0', reason: 'no source files found, nothing to trust' };
  const soft = newSoft + baselinedSoft;
  const softNote = baselinedSoft > 0 ? `${newSoft} new soft, ${baselinedSoft} baselined soft` : `${soft} soft`;
  if (baselinedHard > 0) {
    const tier = hard + baselinedHard <= limits.t1MaxHard && soft <= limits.t1MaxSoft ? 'T1' : 'T0';
    return {
      tier,
      reason: `${hard} new hard, ${baselinedHard} baselined hard, ${softNote} (debt caps tier at ${tier}; T1 allows <= ${limits.t1MaxHard} hard in total)`,
    };
  }
  if (hard === 0 && soft === 0) return { tier: 'T3', reason: 'every gate clean' };
  if (hard === 0 && soft <= limits.t2MaxSoft) return { tier: 'T2', reason: `0 hard, ${softNote} (T2 allows <= ${limits.t2MaxSoft} soft)` };
  if (hard <= limits.t1MaxHard && soft <= limits.t1MaxSoft) {
    return { tier: 'T1', reason: `${hard} hard, ${softNote} (T1 allows <= ${limits.t1MaxHard} hard, <= ${limits.t1MaxSoft} soft)` };
  }
  return { tier: 'T0', reason: `${hard} hard, ${softNote}: beyond T1 limits` };
}

export const isTier = (value: unknown): value is Tier => typeof value === 'string' && (TIERS as readonly string[]).includes(value);
export const tierBelow = (tier: Tier, floor: Tier): boolean => TIERS.indexOf(tier) < TIERS.indexOf(floor);
