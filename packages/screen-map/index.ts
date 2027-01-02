// Look at every screen of an app, and prove that the looking works. bin/siso-screen-map.ts runs gaps and walk, bin/siso-walks.ts the last two.
//   mapGaps(map, surfacesIn(files))   what the code shows and the map does not have, and the other way round
//   walkScreens({ map, origin, ... }) open each screen in a real browser and say what is wrong with it
//   walkRoles({ base, roles })        open what each role is offered, and what it must not have, as that role
//   walkForms({ urls })               type into every field and look whether it stays put
//   provePlants({ app, plants, ... }) put a mistake on each screen of a copy; the walk has to find it for the right reason
export { mapGaps, parseScreenMap, surfacesIn } from './map.core.ts';
export type { MapGap, Screen, ScreenMap, Surface } from './map.core.ts';
export { LOOK, lookFaults, parseLook } from './look.core.ts';
export type { Box, Fault, Look, LookKind, Popup, Words } from './look.core.ts';
export { walkScreens } from './walk.ts';
export type { Known, ScreenResult, WalkKind, WalkOptions, WalkReport } from './walk.ts';
export { DEFAULT_MENU, formatWalk, walkRoles } from './role-walk.ts';
export type { RoleWalkOptions, WalkFinding, WalkReport as RoleWalkReport, WalkRole } from './role-walk.ts';
export { formatForms, walkForms } from './form-walk.ts';
export type { FormFinding, FormReport, FormWalkOptions } from './form-walk.ts';
export { parseScreenPlants, provePlants } from './plants.ts';
export type { PlantOptions, PlantReport, PlantRow, ScreenPlant } from './plants.ts';

import { FLOW_GAP_RULES, findFlowGaps } from './flow-gaps.ts';
export { FLOW_GAP_RULES, findFlowGaps };
export type { FlowEdge, FlowGap, FlowGapOptions, FlowGapRule, FlowGraph, FlowNode } from './flow-gaps.ts';
