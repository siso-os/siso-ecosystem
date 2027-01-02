export { runVaccineSuite } from './vaccine.ts';
export type { ScarVaccine, VaccineAuditRow, VaccineSuiteReport } from './vaccine.ts';
export { judgeGuardRun, loadRepoVaccines, runRepoVaccines, runScarGuardTests, scanRepoVaccineState, SCAR_GUARD_ENV } from './repo-vaccines.ts';
export type { GuardCounts, RepoVaccineState, ScarGuardReport, ScarGuardRow } from './repo-vaccines.ts';
export { goneSince, PUT_BACK, readLedgers, readPlants, replantScars, touchedSince, unfit, unplantedNews } from './replant.ts';
export type { Plant, PlantedScar, ReplantMode, ReplantOptions, ReplantReport, ReplantRow } from './replant.ts';
export { askInOne } from './in-one.ts';
export type { Ask as ScarPreview, Answer as ScarPreviewResult } from './in-one.ts';
export { businessVaccines, releasePassed } from './business.ts';
export type { BusinessEvidence, ReleaseRun } from './business.ts';
export { multistreamVaccines, runMultistreamGate } from './multistream-gate.ts';
export type { MultistreamEvidence } from './multistream-gate.ts';
export {
  DEFAULT_HEALTHY_HOST_STATE, DEFAULT_HEALTHY_LINUX_PROD_STATE, HOST_SCAR_VACCINES, LINUX_PROD_HOST_VACCINES,
} from './host-scars.ts';
export type {
  CgroupSliceSample, HostScarState, LinuxEdgeEndpointSample, LinuxPgRuntimeSample, LinuxProdHostState,
  LinuxSocketListenerSample, WorkspaceCleanupSample,
} from './host-scars.ts';
