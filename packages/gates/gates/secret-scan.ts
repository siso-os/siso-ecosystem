// secret-scan: no secret in the tree, and no real creator in a test or fixture (Acme Rule 5). Ported shapes: private
// keys, cloud and SaaS tokens (AWS, GitHub, Slack, Stripe live, Google, Anthropic, OpenAI), JWTs, credentials inside
// URLs (local and placeholder hosts and passwords skipped) and high-entropy values assigned to a key-like name. Acme's
// real-creators check is ported as data: a list of salted sha256 hashes, never names; every letter-and-digit token of a
// test file is hashed and looked up. Findings never print the value. Secret findings are safety-kind: a frozen file is
// still scanned.
import { finder } from '../types.ts';
import type { Finding, Gate } from '../types.ts';

const ID = 'secret-scan';
const SEE = 'packages/gates/gates/secret-scan.ts';

export const secretScan: Gate = {
  id: ID,
  see: SEE,
  run(ctx) {
    const find = finder(ID, SEE);
    const findings: Finding[] = [];
    for (const f of ctx.scan.files) {
      for (const s of f.secretsSuspects) {
        const creator = s.rule === 'real-creator';
        findings.push(find({ rule: `secret/${s.rule}`, file: f.path, line: s.line, kind: 'safety', message: s.detail,
          fix: creator
            ? 'Use a drill creator; never name a real one in a test, fixture or comment (say "her" or "a real creator").'
            : `Remove it, rotate the credential (it is in git history now), and read it from the environment. A known false hit may say \`${ctx.config.secrets.allowMarker} <reason>\`.` }));
      }
    }
    return { findings, metrics: { suspects: findings.length } };
  },
};
