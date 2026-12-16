// Content-hash and delta transfer gate: turns repeated full-archive uploads into 0 bytes when unchanged
// or minimal incremental deltas paced to live Wi-Fi airtime headroom. Pure: no I/O or wall clock.
import type { CongestionSource, Kbps } from './types.core.ts';
import { kbps } from './types.core.ts';

export interface ManifestEntry {
  readonly path: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly sha256: string;
}

export interface DeltaTransferOptions {
  readonly governorRateKbps: Kbps;
  readonly congestion: CongestionSource;
  readonly doubleHopWifi: boolean;
  readonly lanCapKbps: Kbps;
}

export interface DeltaTransferPlan {
  readonly shouldTransfer: boolean;
  readonly skipReason: 'unchanged' | 'air_congested_defer' | null;
  readonly added: readonly ManifestEntry[];
  readonly modified: readonly ManifestEntry[];
  readonly deletedPaths: readonly string[];
  readonly totalBytesFull: number;
  readonly deltaBytes: number;
  readonly bytesSaved: number;
  readonly reductionRatio: number;
  readonly pacingKbps: Kbps;
  readonly manifestFingerprint: string;
}

/** Deterministic FNV-1a 64-bit hex fingerprint over sorted manifest rows (zero crypto I/O). */
export function fingerprintManifest(entries: readonly ManifestEntry[]): string {
  const sorted = entries.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const e of sorted) {
    const row = `${e.path}\0${String(e.sizeBytes)}\0${e.sha256}\n`;
    for (let i = 0; i < row.length; i += 1) {
      h ^= BigInt(row.charCodeAt(i));
      h = (h * prime) & mask;
    }
  }
  return h.toString(16).padStart(16, '0');
}

export function planDeltaTransfer(
  previous: readonly ManifestEntry[],
  current: readonly ManifestEntry[],
  options: DeltaTransferOptions,
): DeltaTransferPlan {
  const prevByPath = new Map<string, ManifestEntry>();
  for (const e of previous) prevByPath.set(e.path, e);

  const currByPath = new Map<string, ManifestEntry>();
  let totalBytesFull = 0;
  for (const e of current) {
    currByPath.set(e.path, e);
    totalBytesFull += Math.max(0, e.sizeBytes);
  }

  const added: ManifestEntry[] = [];
  const modified: ManifestEntry[] = [];
  const deletedPaths: string[] = [];

  for (const e of current) {
    const old = prevByPath.get(e.path);
    if (old === undefined) {
      added.push(e);
    } else if (old.sha256 !== e.sha256 || old.sizeBytes !== e.sizeBytes) {
      modified.push(e);
    }
  }

  for (const e of previous) {
    if (!currByPath.has(e.path)) deletedPaths.push(e.path);
  }

  let deltaBytes = 0;
  for (const e of added) deltaBytes += Math.max(0, e.sizeBytes);
  for (const e of modified) deltaBytes += Math.max(0, e.sizeBytes);

  const prevFp = fingerprintManifest(previous);
  const currFp = fingerprintManifest(current);
  const unchanged = prevFp === currFp && added.length === 0 && modified.length === 0 && deletedPaths.length === 0;

  const bytesSaved = Math.max(0, totalBytesFull - deltaBytes);
  const reductionRatio =
    totalBytesFull === 0 ? 1 : deltaBytes === 0 ? Number.POSITIVE_INFINITY : Number((totalBytesFull / deltaBytes).toFixed(2));

  const basePace = options.doubleHopWifi
    ? Math.min(options.governorRateKbps, options.lanCapKbps)
    : options.governorRateKbps;
  const paceMultiplier = options.congestion === 'idle' ? 0.5 : options.congestion === 'line' ? 0.25 : 0.1;
  const pacingKbps = kbps(Math.max(1_000, basePace * paceMultiplier));

  if (unchanged) {
    return {
      shouldTransfer: false,
      skipReason: 'unchanged',
      added: [],
      modified: [],
      deletedPaths: [],
      totalBytesFull,
      deltaBytes: 0,
      bytesSaved: totalBytesFull,
      reductionRatio: totalBytesFull === 0 ? 1 : Number.POSITIVE_INFINITY,
      pacingKbps: kbps(0),
      manifestFingerprint: currFp,
    };
  }

  if (options.congestion === 'air' || options.congestion === 'both') {
    return {
      shouldTransfer: false,
      skipReason: 'air_congested_defer',
      added,
      modified,
      deletedPaths,
      totalBytesFull,
      deltaBytes,
      bytesSaved,
      reductionRatio,
      pacingKbps,
      manifestFingerprint: currFp,
    };
  }

  return {
    shouldTransfer: true,
    skipReason: null,
    added,
    modified,
    deletedPaths,
    totalBytesFull,
    deltaBytes,
    bytesSaved,
    reductionRatio,
    pacingKbps,
    manifestFingerprint: currFp,
  };
}
