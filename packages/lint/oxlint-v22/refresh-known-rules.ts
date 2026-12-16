// Regenerates known-rules.json from the oxlint binary found by findOxlint(). Run when oxlint is upgraded.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { findOxlint, liveRuleList, oxlintVersion } from './oxlint-bin.ts';

const bin = findOxlint();
const rules = liveRuleList(bin);
const out = fileURLToPath(new URL('known-rules.json', import.meta.url));
const note = 'Rule ids printed by `oxlint --rules`, as plugin/rule. Regenerate: node packages/lint/oxlint-v22/refresh-known-rules.ts';
writeFileSync(out, `${JSON.stringify({ oxlint: oxlintVersion(bin), note, rules }, null, 1)}\n`);
process.stdout.write(`${rules.length} rules -> ${out}\n`);
