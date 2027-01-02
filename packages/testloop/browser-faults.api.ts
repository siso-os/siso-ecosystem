// Door for generic real-browser fault-injection primitives, shared by testloop and ui-verify.
export {
  applyFaultToCdpPage, BROWSER_FAULTS_SCHEMA, buildCdpFailRequest, buildCdpFaultCommands, buildCdpFulfill503,
  buildCdpRestoreCommands, buildDeviceRevokedInitScript, createFaultController, faultMatchesUrl, resolveBusy503Response,
} from './browser-faults.ts';
export type {
  BrowserFault, BrowserFaultController, Busy503Fault, CdpCommand, CdpFaultFields, CdpFaultPage, CutNetworkFault,
  CutNetworkMode, DeviceRevokedFault, DeviceRevokedReason, FaultEvent, FaultEvidence, RevokableDevice, SlowLinkFault,
} from './browser-faults.ts';
export { assertLoopbackUpstream, createBrowserFaultProxy } from './browser-fault-proxy.ts';
export type { BrowserFaultProxy, BrowserFaultProxyOptions } from './browser-fault-proxy.ts';
export { parseFaultSpec, runBrowserFaultsCli, runLoopbackSelfTest } from './bin/run-browser-faults.ts';
export type { BrowserFaultsIo } from './bin/run-browser-faults.ts';
