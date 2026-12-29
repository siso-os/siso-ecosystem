// The scanner's front door: one walk, one read, one lex, every fact a gate needs.
export { scan } from './scan.ts';
export type { Reader, ScanOptions, ScanResult } from './scan.ts';
export type { Fact, FileFacts, ImportRef, ScanSpec } from './facts.ts';
export type { Resolved } from './resolve.ts';
export { globMatcher } from './glob.ts';
export { lexJs, lexSql } from './lex.ts';
export {
  buildSeamXrayArgs, parseSeamXrayReport, resolveSeamXrayBinary, runSeamXray, SEAM_XRAY_SCHEMA,
} from './seam-xray-native.ts';
export type {
  AllowedSeamFinding, OrphanTableFinding, PhantomTableFinding, ProtectedTableWriteFinding,
  SeamXrayCatalog, SeamXrayFindings, SeamXrayFunction, SeamXrayOptions, SeamXrayReport,
  SeamXrayRpcCall, SeamXrayRunResult, SeamXrayStats, SeamXrayTable, SeamXrayTableRef,
  SeamXrayTrigger, SeamXrayView, UnreachableModuleFinding, WriteOnlyTableFinding,
} from './seam-xray-native.ts';
export {
  benchmarkNativeParity, NATIVE_ACCEL_TOOLS, NativeToolError, probeNativeCapabilities, resolveNativeTool, runNativeOrFallback,
} from './native-accel.ts';
export type {
  NativeAccelOptions, NativeAccelTool, NativeAnswer, NativeCapability, NativeFound, NativeMissing, NativeParity, NativeResolution, NativeRun,
  NativeTelemetry, NativeTrust,
} from './native-accel.ts';
