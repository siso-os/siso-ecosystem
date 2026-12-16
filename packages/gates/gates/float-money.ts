// The float-money gate: money is integer minor units (ADR 20). The scanner reports money suspects once per line:
//   money/float-arith        a money name meets a decimal literal (`amount * 0.15`, `price = 9.99`)
//   money/parse-float        parseFloat(<money>)        money/to-fixed  <money>.toFixed()
//   money/zod-float          a money field that is z.number() without .int()
//   money/sql-float-column   a money column typed real / float / double precision / numeric / decimal / money
// A name is money when one of its words is a money word (camelCase and _ split, so "network" is not "net"); a rate
// word (percent, rate, ratio, per, share, bps) makes it not an amount. `// float-money: <reason>` exempts a line.
import { globMatcher } from '../../scan/index.ts';
import { finder } from '../types.ts';
import type { Finding, Gate } from '../types.ts';

const ID = 'float-money';
const SEE = 'packages/gates/gates/float-money.ts';
const FIX: Record<string, string> = {
  'money/sql-float-column': 'Use bigint minor units (amount_cents bigint not null); a shipped migration is never edited, so convert in a new forward migration.',
  'money/zod-float': 'Use z.number().int() (or z.bigint()) for money fields.',
};
const FIX_ARITH = 'Use integer minor units (bps or cents helper); put negative-test floats in fixtures/*.json, or say `// float-money: <reason>`.';

export const floatMoney: Gate = {
  id: ID,
  see: SEE,
  run(ctx) {
    const find = finder(ID, SEE);
    const allow = globMatcher(ctx.config.money.allow);
    const findings: Finding[] = [];
    for (const f of ctx.scan.files) {
      if (!f.moneySuspects.length || allow(f.path)) continue;
      for (const s of f.moneySuspects) {
        findings.push(find({ rule: s.rule, file: f.path, line: s.line, kind: 'safety', message: `float money: ${s.detail}`, fix: FIX[s.rule] ?? FIX_ARITH }));
      }
    }
    return { findings, metrics: { suspects: findings.length } };
  },
};
