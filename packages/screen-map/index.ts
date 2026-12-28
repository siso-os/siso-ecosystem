// Look at every screen of an app, and prove that the looking works. bin/siso-screen-map.ts runs gaps and walk.
//   mapGaps(map, surfacesIn(files))   what the code shows and the map does not have, and the other way round
//   walkScreens({ map, origin, ... }) open each screen in a real browser and say what is wrong with it
//   provePlants({ app, plants, ... }) put a mistake on each screen of a copy; the walk has to find it for the right reason
export { mapGaps, parseScreenMap, surfacesIn } from './map.core.ts';
export type { MapGap, Screen, ScreenMap, Surface } from './map.core.ts';
export { LOOK, lookFaults, parseLook } from './look.core.ts';
export type { Box, Fault, Look, LookKind, Popup, Words } from './look.core.ts';
export { walkScreens } from './walk.ts';
export type { Known, ScreenResult, WalkKind, WalkOptions, WalkReport } from './walk.ts';
export { parseScreenPlants, provePlants } from './plants.ts';
export type { PlantOptions, PlantReport, PlantRow, ScreenPlant } from './plants.ts';

import { FLOW_GAP_RULES, findFlowGaps } from './flow-gaps.ts';
export { FLOW_GAP_RULES, findFlowGaps };
export type { FlowEdge, FlowGap, FlowGapOptions, FlowGapRule, FlowGraph, FlowNode } from './flow-gaps.ts';
