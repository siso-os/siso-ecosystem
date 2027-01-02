#!/usr/bin/env node
import { cacheLintCli } from './cli.ts';
import { quote, type Price } from './pricing.ts';
import { scan } from './run.ts';

// Standard API rates in mills per million tokens. Cache writes have provider-specific lifetimes.
const source = 'platform.claude.com/docs/en/about-claude/pricing + developers.openai.com/api/docs/pricing, 2026-12-26';
const claude: Price[] = [
  { model: 'claude-opus-5-6', tier: 'all', base: 4000, write5m: 5000, write1h: 8000, hit: 200, maxTokens: null },
  { model: 'claude-sonnet-5-6', tier: 'all', base: 2000, write5m: 2500, write1h: 4000, hit: 100, maxTokens: null },
  { model: 'claude-haiku-5-5', tier: '<=100K', base: 100, write5m: 125, write1h: 200, hit: 10, maxTokens: 100_000 },
  { model: 'claude-haiku-5-5', tier: '>100K', base: 500, write5m: 625, write1h: 1000, hit: 50, maxTokens: null },
];

function costs(tokens: number) {
  const long = tokens > 272_000;
  const models = [['gpt-6.3-astra', 8000, 400], ['gpt-6.2-sol', 2000, 100], ['gpt-6.1-terra', 1000, 50], ['gpt-6-luna', 100, 10]] as const;
  const gpt = models.map(([model, base, hit]) => {
    const factor = long ? 2 : 1;
    const missMills = tokens * base * factor;
    const hitMills = tokens * hit * factor;
    return {
      model, tier: long ? '>272K' : '<=272K', tokens,
      missUsd: missMills / 1e9, hitUsd: hitMills / 1e9,
      write30mUsd: (missMills * 5) / 4e9, write12hUsd: (missMills * 5) / 2e9,
      readMultiplier: hit / base, missOverHit: base / hit,
    };
  });
  return [...quote(tokens, claude), ...gpt];
}

process.exitCode = cacheLintCli((options) => scan(options, { costs, source }));
