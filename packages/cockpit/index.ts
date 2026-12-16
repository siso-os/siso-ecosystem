// Door for @siso/platform/cockpit — client-owned roles.json -> real stock T3 policy.json, Claude marketplace, Bifrost caps & Exit Drill.
export {
  CYTO_VERSION,
  DRIVERS,
  ORG_REPO,
  RENDERED_NAMES,
  ROLES_SCHEMA_ID,
  SEAT_ID,
  SKILL_PACK,
  T3_DRIVER_MAP,
  TIER_MODE,
  TIERS,
  canonicalRoles,
  parseRoles,
  renderCockpit,
  rolesDigest,
  validateRoles,
} from './cockpit.ts';
export type { Driver, RenderedFiles, Roles, RuntimeMode, Seat, T3Driver, Tier, Validation } from './cockpit.ts';
export { runExitDrill } from './exit-drill.ts';
export type { DrillCheck, DrillResult } from './exit-drill.ts';
