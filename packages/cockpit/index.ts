// Door for @siso/platform/cockpit — client-owned roles.json -> real stock T3 policy.json, Claude marketplace, Bifrost caps & Exit Drill.
export {
  ORG_REPO,
  RENDERED_NAMES,
  ROLES_SCHEMA_ID,
  SEAT_ID,
  SKILL_PACK,
  parseRoles,
  renderCockpit,
  validateRoles,
} from '../../.out/kit/cockpit.ts';
export type { Driver, RenderedFiles, Roles, RuntimeMode, Seat, T3Driver, Tier, Validation } from '../../.out/kit/cockpit.ts';
export { runExitDrill } from '../../.out/kit/exit-drill.ts';
export type { DrillCheck, DrillResult } from '../../.out/kit/exit-drill.ts';
