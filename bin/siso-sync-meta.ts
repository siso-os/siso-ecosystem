#!/usr/bin/env node
// siso-sync-meta: regenerates BEDROCK-STATUS.json, corpus/corpus-index.json and REPO-MAP.md so none drifts.
import { runSyncMeta } from '../packages/fleet/index.ts';

export { corpusIndexOf, runSyncMeta, STATUS_FILE, STATUS_MAX_BYTES, statusOf } from '../packages/fleet/index.ts';

if (import.meta.main) process.exitCode = runSyncMeta(process.argv.slice(2));
