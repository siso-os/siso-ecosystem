// Door for @siso/platform/cockpit — client-owned roles.json -> real stock T3 policy.json, Claude marketplace, Bifrost caps & Exit Drill.
export {
  ORG_REPO,
  RENDERED_NAMES,
  ROLES_SCHEMA_ID,
  SEAT_ID,
  SISO_VERSION as CYTO_VERSION,
  SKILL_PACK,
  parseRoles,
  renderCockpit,
  validateRoles,
} from '../../packs/agent-stack/src/cockpit.ts';
export type { Driver, RenderedFiles, Roles, RuntimeMode, Seat, T3Driver, Tier, Validation } from '../../packs/agent-stack/src/cockpit.ts';
export { runExitDrill } from '../../packs/agent-stack/src/exit-drill.ts';
export type { DrillCheck, DrillResult } from '../../packs/agent-stack/src/exit-drill.ts';
