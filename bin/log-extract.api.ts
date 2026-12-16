// The door to siso-log-extract's pure extractor, for the agent hooks (.agents/hooks/tool-output-cap.ts) and any slice
// that caps a log without shelling out to the CLI.
export { DEFAULT_MAX_BYTES, extractFailureWindow, spillPathFor } from './siso-log-extract.ts';
