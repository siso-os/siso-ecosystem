// List prices per million input tokens, in mills (1/1000 USD) so every price is an integer.
// [PRIMARY: platform.claude.com/docs/en/about-claude/pricing, fetched 2026-12-09]. A cache hit bills the read price; a
// miss bills the base price; the request that fills the cache bills the 5-minute (1.25x) or 1-hour (2x) write price.
// Worked check: a 200K-token Fable 5.2 prefix is $1.60 on a miss and $0.04 on a hit (40x); $2.00 is its 5m write.
export interface Price {
  readonly model: string;
  readonly tier: string;
  readonly base: number;
  readonly write5m: number;
  readonly write1h: number;
  readonly hit: number;
  readonly maxTokens: number | null;
}

export const PRICE_SOURCE = 'PRIMARY: platform.claude.com/docs/en/about-claude/pricing, fetched 2026-12-09';
export const PRICES: readonly Price[] = [
  { model: 'claude-fable-5-2', tier: 'all', base: 8000, write5m: 10_000, write1h: 16_000, hit: 200, maxTokens: null },
  { model: 'claude-opus-5-5', tier: 'all', base: 4000, write5m: 5000, write1h: 8000, hit: 200, maxTokens: null },
  { model: 'claude-sonnet-5-5', tier: 'all', base: 2000, write5m: 2500, write1h: 4000, hit: 100, maxTokens: null },
  { model: 'claude-haiku-5-5', tier: '<=100K', base: 100, write5m: 125, write1h: 200, hit: 10, maxTokens: 100_000 },
  { model: 'claude-haiku-5-5', tier: '>100K', base: 500, write5m: 625, write1h: 1000, hit: 50, maxTokens: null },
];

/** Tokens from bytes when no measured count is given: about 4 bytes a token in English, +30% for the 4.7+ tokenizer. */
export const TOKEN_FORMULA = 'DERIVED: ceil(bytes / 4 x 1.3); pass --tokens N for a measured count';
export const estimateTokens = (bytes: number): number => Math.ceil((bytes / 4) * 1.3);

export interface Cost {
  readonly model: string;
  readonly tier: string;
  readonly tokens: number;
  readonly missUsd: number;
  readonly write5mUsd: number;
  readonly write1hUsd: number;
  readonly hitUsd: number;
  readonly readMultiplier: number;
  readonly missOverHit: number;
}

const usd = (tokens: number, mills: number): number => (tokens * mills) / 1e9;

/** One row per model, at the price tier this prompt size falls in. */
export function costs(tokens: number): Cost[] {
  return [...new Set(PRICES.map((p) => p.model))].flatMap((model) => {
    const p = PRICES.find((x) => x.model === model && (x.maxTokens === null || tokens <= x.maxTokens));
    return p ? [{
      model, tier: p.tier, tokens, missUsd: usd(tokens, p.base), write5mUsd: usd(tokens, p.write5m), write1hUsd: usd(tokens, p.write1h),
      hitUsd: usd(tokens, p.hit), readMultiplier: p.hit / p.base, missOverHit: p.base / p.hit,
    }] : [];
  });
}
