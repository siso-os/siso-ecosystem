export interface Price {
  readonly model: string;
  readonly tier: string;
  readonly base: number;
  readonly write5m: number;
  readonly write1h: number;
  readonly hit: number;
  readonly maxTokens: number | null;
}

/** Tokens from bytes when no measured count is given: about 4 bytes a token in English, +30% for the 4.7+ tokenizer. */
export const TOKEN_FORMULA = 'DERIVED: ceil(bytes / 4 x 1.3); pass --tokens N for a measured count';
export const estimateTokens = (bytes: number): number => Math.ceil((bytes / 4) * 1.3);

export interface Cost {
  readonly model: string;
  readonly tier: string;
  readonly tokens: number;
  readonly missUsd: number;
  readonly write5mUsd?: number;
  readonly write30mUsd?: number;
  readonly write12hUsd?: number;
  readonly write1hUsd?: number;
  readonly hitUsd: number;
  readonly readMultiplier: number;
  readonly missOverHit: number;
}

const usd = (tokens: number, mills: number): number => (tokens * mills) / 1e9;

/** One row per model, at the price tier this prompt size falls in. */
export function quote(tokens: number, prices: readonly Price[]): Cost[] {
  return [...new Set(prices.map((p) => p.model))].flatMap((model) => {
    const p = prices.find((x) => x.model === model && (x.maxTokens === null || tokens <= x.maxTokens));
    return p ? [{
      model, tier: p.tier, tokens, missUsd: usd(tokens, p.base), write5mUsd: usd(tokens, p.write5m), write1hUsd: usd(tokens, p.write1h),
      hitUsd: usd(tokens, p.hit), readMultiplier: p.hit / p.base, missOverHit: p.base / p.hit,
    }] : [];
  });
}
