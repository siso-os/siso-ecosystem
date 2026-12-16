// capability-not-role: code authorizes on a capability, never on a role name. Roles differ per customer; the role list
// comes from config (`roles.names`, e.g. Acme's thirteen), not six built-in words. Flagged: a role-named identifier
// compared to a literal, a collection searched for a role name, switch on a role, hasRole()-style calls and is<Role>
// identifiers. The one file that maps roles to capabilities is listed in `roles.allow`; `// capability-ok: <reason>`
// exempts one line.
import { globMatcher } from '../../scan/index.ts';
import { finder } from '../types.ts';
import type { Finding, Gate } from '../types.ts';

const ID = 'capability-not-role';
const SEE = 'packages/gates/gates/capability-not-role.ts';

export const capabilityNotRole: Gate = {
  id: ID,
  see: SEE,
  run(ctx) {
    const find = finder(ID, SEE);
    const allow = globMatcher(ctx.config.roles.allow);
    const findings: Finding[] = [];
    for (const f of ctx.scan.files) {
      if (!f.roleChecks.length || allow(f.path)) continue;
      for (const r of f.roleChecks) {
        findings.push(find({ rule: 'role-check', file: f.path, line: r.line, message: `role-name authorization: ${r.detail}`,
          fix: `Check a capability (can(actor, "area:verb")); map roles to capabilities only in ${ctx.config.roles.allow[0] ?? 'the one allowlisted file'}, or add \`// ${ctx.config.roles.exemptMarker} <reason>\`.` }));
      }
    }
    return { findings, metrics: { roleChecks: findings.length } };
  },
};
