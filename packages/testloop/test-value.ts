// Deterministic 2-fold coverage + historical fault-value test pruner and ranker (0 LLM tokens).
// Scores every test file by (1) unique line & branch coverage and (2) historical fault catch count,
// iteratively flagging strictly redundant zero-unique-value tests without ever dropping a unique fault catcher.
export const TEST_VALUE_SCHEMA = 'siso.testloop.test-value/1' as const;

export interface TestValueRecord {
  readonly test: string;
  /** Covered line IDs (e.g. `src/pay.ts:42`). */
  readonly coveredLines: readonly string[];
  /** Covered branch IDs (e.g. `src/pay.ts:42:b1`). */
  readonly coveredBranches?: readonly string[];
  /** Historical fault / mutant / regression IDs caught by this test. */
  readonly caughtFaults?: readonly string[];
  /** Historical fault catch count when individual fault IDs are not enumerated. */
  readonly faultCatchCount?: number;
  /** Runtime duration in ms (used for value-per-second ranking and pruning slower clones first). */
  readonly durationMs?: number;
  /** Pin this test so it is never flagged as prunable. */
  readonly pinned?: boolean;
}

export interface TestValueOptions {
  /** Weight per uniquely covered line. Default 1. */
  readonly lineWeight?: number;
  /** Weight per uniquely covered branch. Default 2. */
  readonly branchWeight?: number;
  /** Weight per unique historical fault caught only by this test. Default 100. */
  readonly uniqueFaultWeight?: number;
  /** Weight per total historical fault caught. Default 25. */
  readonly faultWeight?: number;
  /**
   * Protect ANY test with historical faults (`totalFaults > 0`) from pruning. Default true.
   * Even when false, a test with `uniqueFaults > 0` or unattributed `faultCatchCount` is NEVER pruned.
   */
  readonly protectAllFaultCatchers?: boolean;
}

export interface TestValueScore {
  readonly test: string;
  readonly rank: number;
  readonly status: 'keep' | 'redundant';
  readonly totalScore: number;
  readonly coverageScore: number;
  readonly faultScore: number;
  readonly valuePerSecond: number | null;
  readonly uniqueLineCount: number;
  readonly uniqueBranchCount: number;
  readonly uniqueFaultCount: number;
  readonly totalLines: number;
  readonly totalBranches: number;
  readonly totalFaults: number;
  readonly durationMs: number;
  readonly pinned: boolean;
  readonly coveredBy: readonly string[];
  readonly reason: string;
}

export interface TestValueInvariants {
  readonly coveragePreserved: boolean;
  readonly branchesPreserved: boolean;
  readonly faultsPreserved: boolean;
  readonly uniqueFaultCatchersDropped: number;
}

export interface TestValueReport {
  readonly schema: typeof TEST_VALUE_SCHEMA;
  readonly totalTests: number;
  readonly keptTests: readonly string[];
  readonly redundantTests: readonly string[];
  readonly ranked: readonly TestValueScore[];
  readonly estimatedSavedMs: number;
  readonly invariants: TestValueInvariants;
}

interface NormalizedRecord {
  readonly test: string;
  readonly lines: ReadonlySet<string>;
  readonly branches: ReadonlySet<string>;
  readonly faults: ReadonlySet<string>;
  readonly extraFaultCount: number;
  readonly totalFaults: number;
  readonly durationMs: number;
  readonly pinned: boolean;
}

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

function incrementAll(freq: Map<string, number>, items: ReadonlySet<string>): void {
  for (const item of items) freq.set(item, (freq.get(item) ?? 0) + 1);
}

function decrementAll(freq: Map<string, number>, items: ReadonlySet<string>): void {
  for (const item of items) {
    const next = (freq.get(item) ?? 0) - 1;
    if (next <= 0) freq.delete(item);
    else freq.set(item, next);
  }
}

function countUnique(freq: ReadonlyMap<string, number>, items: ReadonlySet<string>): number {
  let n = 0;
  for (const item of items) if (freq.get(item) === 1) n += 1;
  return n;
}

function isSubsumed(freq: ReadonlyMap<string, number>, items: ReadonlySet<string>): boolean {
  for (const item of items) {
    if ((freq.get(item) ?? 0) <= 1) return false;
  }
  return true;
}

function findCoveringTests(
  target: NormalizedRecord,
  keptMap: ReadonlyMap<string, NormalizedRecord>,
): readonly string[] {
  const coverers = new Set<string>();
  const neededLines = new Set(target.lines);
  const neededBranches = new Set(target.branches);
  const keptList = [...keptMap.values()].toSorted((a, b) => a.test.localeCompare(b.test));
  for (const other of keptList) {
    if (other.test === target.test) continue;
    let contributed = false;
    for (const l of other.lines) {
      if (neededLines.delete(l)) contributed = true;
    }
    for (const b of other.branches) {
      if (neededBranches.delete(b)) contributed = true;
    }
    if (contributed) coverers.add(other.test);
    if (neededLines.size === 0 && neededBranches.size === 0) break;
  }
  return [...coverers].toSorted();
}

/**
 * Rank tests by 2-fold value (unique line/branch coverage + historical fault catches) and
 * iteratively identify strictly redundant zero-unique-value tests while preserving 100% of
 * covered lines, covered branches, and fault catchers.
 */
export function rankAndPruneTests(
  records: readonly TestValueRecord[],
  options: TestValueOptions = {},
): TestValueReport {
  const lineWeight = options.lineWeight ?? 1;
  const branchWeight = options.branchWeight ?? 2;
  const uniqueFaultWeight = options.uniqueFaultWeight ?? 100;
  const faultWeight = options.faultWeight ?? 25;
  const protectAllFaultCatchers = options.protectAllFaultCatchers ?? true;

  // Deduplicate records by test path deterministically (merging sets if duplicated).
  const byTest = new Map<string, NormalizedRecord>();
  for (const rec of records) {
    const test = rec.test.trim();
    if (test === '') continue;
    const prev = byTest.get(test);
    const lines = new Set<string>(prev?.lines ?? []);
    for (const l of rec.coveredLines) if (l !== '') lines.add(l);
    const branches = new Set<string>(prev?.branches ?? []);
    for (const b of rec.coveredBranches ?? []) if (b !== '') branches.add(b);
    const faults = new Set<string>(prev?.faults ?? []);
    for (const f of rec.caughtFaults ?? []) if (f !== '') faults.add(f);
    const explicitCount = Math.max(0, Math.trunc(rec.faultCatchCount ?? 0));
    const totalFaults = Math.max(faults.size, explicitCount, prev?.totalFaults ?? 0);
    const extraFaultCount = Math.max(0, totalFaults - faults.size);
    const durationMs = Math.max(0, Number.isFinite(rec.durationMs) ? (rec.durationMs ?? 0) : (prev?.durationMs ?? 0));
    const pinned = Boolean(rec.pinned) || Boolean(prev?.pinned);
    byTest.set(test, { test, lines, branches, faults, extraFaultCount, totalFaults, durationMs, pinned });
  }

  const normalized = [...byTest.values()].toSorted((a, b) => a.test.localeCompare(b.test));
  const initialLineFreq = new Map<string, number>();
  const initialBranchFreq = new Map<string, number>();
  const initialFaultFreq = new Map<string, number>();
  for (const rec of normalized) {
    incrementAll(initialLineFreq, rec.lines);
    incrementAll(initialBranchFreq, rec.branches);
    incrementAll(initialFaultFreq, rec.faults);
  }

  // Compute initial 2-fold scores for every test.
  const initialStats = new Map<string, {
    readonly uniqueLineCount: number;
    readonly uniqueBranchCount: number;
    readonly uniqueFaultCount: number;
    readonly coverageScore: number;
    readonly faultScore: number;
    readonly totalScore: number;
  }>();

  for (const rec of normalized) {
    const uniqueLineCount = countUnique(initialLineFreq, rec.lines);
    const uniqueBranchCount = countUnique(initialBranchFreq, rec.branches);
    const uniqueFaultCount = countUnique(initialFaultFreq, rec.faults);
    const breadthBonus = rec.lines.size * 0.01 + rec.branches.size * 0.02;
    const coverageScore = round4(uniqueLineCount * lineWeight + uniqueBranchCount * branchWeight + breadthBonus);
    const faultScore = round4(uniqueFaultCount * uniqueFaultWeight + rec.totalFaults * faultWeight);
    const totalScore = round4(coverageScore + faultScore);
    initialStats.set(rec.test, { uniqueLineCount, uniqueBranchCount, uniqueFaultCount, coverageScore, faultScore, totalScore });
  }

  // Iterative greedy strict redundancy pruning: removes at most one strictly subsumed test per pass
  // so mutually-identical clones never both get pruned.
  const keptMap = new Map<string, NormalizedRecord>(normalized.map((r) => [r.test, r]));
  const liveLineFreq = new Map(initialLineFreq);
  const liveBranchFreq = new Map(initialBranchFreq);
  const liveFaultFreq = new Map(initialFaultFreq);
  const prunedTests = new Set<string>();

  const canPrune = (rec: NormalizedRecord): boolean => {
    if (rec.pinned) return false;
    if (rec.extraFaultCount > 0) return false;
    if (protectAllFaultCatchers && rec.totalFaults > 0) return false;
    // Never drop any unique fault catcher, even if protectAllFaultCatchers is false.
    if (!isSubsumed(liveFaultFreq, rec.faults)) return false;
    if (!isSubsumed(liveLineFreq, rec.lines)) return false;
    if (!isSubsumed(liveBranchFreq, rec.branches)) return false;
    return true;
  };

  for (let pass = 0; pass < normalized.length; pass++) {
    const candidates: NormalizedRecord[] = [];
    for (const rec of keptMap.values()) {
      if (canPrune(rec)) candidates.push(rec);
    }
    if (candidates.length === 0) break;

    const orderedCandidates = candidates.toSorted((a, b) => {
      const sa = initialStats.get(a.test)?.totalScore ?? 0;
      const sb = initialStats.get(b.test)?.totalScore ?? 0;
      if (sa !== sb) return sa - sb; // lowest value first
      if (a.durationMs !== b.durationMs) return b.durationMs - a.durationMs; // slowest redundant test first
      const covA = a.lines.size + a.branches.size;
      const covB = b.lines.size + b.branches.size;
      if (covA !== covB) return covA - covB; // narrowest coverage first
      return b.test.localeCompare(a.test); // deterministic tie-breaker
    });

    const victim = orderedCandidates[0];
    if (victim === undefined) break;
    keptMap.delete(victim.test);
    prunedTests.add(victim.test);
    decrementAll(liveLineFreq, victim.lines);
    decrementAll(liveBranchFreq, victim.branches);
    decrementAll(liveFaultFreq, victim.faults);
  }

  // Verify mathematical preservation invariants directly against initial union sets.
  const keptLines = new Set<string>();
  const keptBranches = new Set<string>();
  const keptFaults = new Set<string>();
  for (const rec of keptMap.values()) {
    for (const l of rec.lines) keptLines.add(l);
    for (const b of rec.branches) keptBranches.add(b);
    for (const f of rec.faults) keptFaults.add(f);
  }
  const coveragePreserved = keptLines.size === initialLineFreq.size;
  const branchesPreserved = keptBranches.size === initialBranchFreq.size;
  const faultsPreserved = keptFaults.size === initialFaultFreq.size;
  let uniqueFaultCatchersDropped = 0;
  for (const test of prunedTests) {
    if ((initialStats.get(test)?.uniqueFaultCount ?? 0) > 0) uniqueFaultCatchersDropped += 1;
  }

  // Rank all tests highest-value first.
  const ordered = normalized.toSorted((a, b) => {
    const sa = initialStats.get(a.test)?.totalScore ?? 0;
    const sb = initialStats.get(b.test)?.totalScore ?? 0;
    if (sb !== sa) return sb - sa;
    const keepA = prunedTests.has(a.test) ? 0 : 1;
    const keepB = prunedTests.has(b.test) ? 0 : 1;
    if (keepB !== keepA) return keepB - keepA;
    if (a.durationMs !== b.durationMs) return a.durationMs - b.durationMs;
    return a.test.localeCompare(b.test);
  });

  let estimatedSavedMs = 0;
  const ranked: TestValueScore[] = ordered.map((rec, idx) => {
    const st = initialStats.get(rec.test) ?? {
      uniqueLineCount: 0,
      uniqueBranchCount: 0,
      uniqueFaultCount: 0,
      coverageScore: 0,
      faultScore: 0,
      totalScore: 0,
    };
    const isRedundant = prunedTests.has(rec.test);
    if (isRedundant) estimatedSavedMs += rec.durationMs;
    const coveredBy = isRedundant ? findCoveringTests(rec, keptMap) : [];
    const valuePerSecond = rec.durationMs > 0 ? round4(st.totalScore / (rec.durationMs / 1000)) : null;

    let reason: string;
    if (isRedundant) {
      reason = coveredBy.length > 0
        ? `strictly redundant: 0 unique lines/branches and 0 protected faults (subsumed by ${coveredBy.join(', ')})`
        : 'strictly redundant: covers 0 lines, 0 branches, and 0 historical faults';
    } else if (rec.pinned) {
      reason = 'kept: explicitly pinned';
    } else if (st.uniqueFaultCount > 0) {
      reason = `kept: unique fault catcher (${st.uniqueFaultCount} unique fault(s), ${rec.totalFaults} total)`;
    } else if (rec.totalFaults > 0) {
      reason = `kept: historical fault catcher (${rec.totalFaults} caught fault(s))`;
    } else if (st.uniqueLineCount > 0 || st.uniqueBranchCount > 0) {
      reason = `kept: unique coverage (${st.uniqueLineCount} unique line(s), ${st.uniqueBranchCount} unique branch(es))`;
    } else {
      reason = 'kept: minimal cover representative preserving shared lines/branches';
    }

    return {
      test: rec.test,
      rank: idx + 1,
      status: isRedundant ? 'redundant' : 'keep',
      totalScore: st.totalScore,
      coverageScore: st.coverageScore,
      faultScore: st.faultScore,
      valuePerSecond,
      uniqueLineCount: st.uniqueLineCount,
      uniqueBranchCount: st.uniqueBranchCount,
      uniqueFaultCount: st.uniqueFaultCount,
      totalLines: rec.lines.size,
      totalBranches: rec.branches.size,
      totalFaults: rec.totalFaults,
      durationMs: rec.durationMs,
      pinned: rec.pinned,
      coveredBy,
      reason,
    };
  });

  return {
    schema: TEST_VALUE_SCHEMA,
    totalTests: normalized.length,
    keptTests: [...keptMap.keys()].toSorted(),
    redundantTests: [...prunedTests].toSorted(),
    ranked,
    estimatedSavedMs: round4(estimatedSavedMs),
    invariants: {
      coveragePreserved,
      branchesPreserved,
      faultsPreserved,
      uniqueFaultCatchersDropped,
    },
  };
}
