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
} from './kit/cockpit.ts';
export type { Driver, RenderedFiles, Roles, RuntimeMode, Seat, T3Driver, Tier, Validation } from './kit/cockpit.ts';
export { runExitDrill } from './kit/exit-drill.ts';
export type { DrillCheck, DrillResult } from './kit/exit-drill.ts';
