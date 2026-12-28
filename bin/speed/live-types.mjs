import { load } from './load.mjs';
export const {
  askLint, askLive, askOxlint, liveBinary, makePin, sameAsPinned, sourceHash,
} = await load('packages/live-types/index.ts');
