// Static Seam X-Ray — event/outbox queue coverage gate.
// Compares producer/consumer literals across current + optional legacy tree and flags orphan-producer (P1),
// orphan-consumer (P1), legacy-producer-dropped (P0 blocking), and worker-never-started (P0 blocking).
import {
  dedupeSorted, isSourcePath, isTestPath, matchesAnyGlob, normalizeRelPath,
  readSeamTree, seamFinding, seamReport, stripCodeComments, toRegExp,
} from './common.ts';
import type { SeamFinding, SeamReport, SourceTree } from './common.ts';

const GATE = 'seams.event-queue-coverage';

export interface EventQueueCoverageConfig {
  readonly producerPatterns?: readonly (string | RegExp)[];
  readonly consumerPatterns?: readonly (string | RegExp)[];
  readonly workerStartPatterns?: readonly (string | RegExp)[];
  readonly workerDefinePatterns?: readonly (string | RegExp)[];
  readonly sourceGlobs?: readonly string[];
  readonly legacySourceGlobs?: readonly string[];
  readonly bootstrapGlobs?: readonly string[];
  readonly externalProduced?: readonly string[];
  readonly externalConsumed?: readonly string[];
  readonly retiredLegacyEvents?: readonly string[];
  readonly legacyTree?: SourceTree;
  readonly testGlobs?: readonly string[];
}

export interface EventFacts {
  readonly producers: ReadonlyMap<string, readonly string[]>;
  readonly consumers: ReadonlyMap<string, readonly string[]>;
  readonly definedWorkers: ReadonlyMap<string, readonly string[]>;
  readonly startedWorkers: ReadonlySet<string>;
}

const DEFAULT_PRODUCERS: readonly RegExp[] = [
  /\b(?:emit|publish|enqueue|dispatch|sendEvent|addJob|pushEvent|enqueueEvent|outbox\.insert|outbox\.add|eventBus\.emit)\s*\(\s*['"`]([A-Za-z][A-Za-z0-9_.:/-]*)['"`]/g,
  /\bevent(?:_type|Type|Name)?\s*[:=]\s*['"`]([A-Za-z][A-Za-z0-9_.:/-]*)['"`]/g,
  /\bINSERT\s+INTO\s+(?:[\w"]+\.)?outbox\b[\s\S]{0,200}?['"]([A-Za-z][A-Za-z0-9_.:/-]*)['"]/gi,
];
const DEFAULT_CONSUMERS: readonly RegExp[] = [
  /\b(?:on|subscribe|consume|handleEvent|registerHandler|registerConsumer|addEventHandler|processJob|queue\.process|worker\.on|outbox\.handle|eventBus\.on|eventBus\.subscribe)\s*\(\s*['"`]([A-Za-z][A-Za-z0-9_.:/-]*)['"`]/g,
];
const DEFAULT_WORKER_DEFINES: readonly RegExp[] = [
  /\b(?:defineWorker|createWorker|registerWorker)\s*\(\s*['"`]([A-Za-z][A-Za-z0-9_.:/-]*)['"`]/g,
  /\bexport\s+(?:async\s+)?function\s+(start[A-Z][A-Za-z0-9_]*Worker|run[A-Z][A-Za-z0-9_]*Worker)\s*\(/g,
];
const DEFAULT_WORKER_STARTS: readonly RegExp[] = [
  /\b(?:startWorker|runWorker|bootWorker|scheduleWorker|launchWorker|worker\.start)\s*\(\s*['"`]([A-Za-z][A-Za-z0-9_.:/-]*)['"`]/g,
  /\bnew\s+Worker\s*\(\s*['"`]([A-Za-z][A-Za-z0-9_.:/-]*)['"`]/g,
];

function recordHit(map: Map<string, Set<string>>, key: string, path: string): void {
  const existing = map.get(key);
  if (existing !== undefined) existing.add(path);
  else map.set(key, new Set([path]));
}

function finalizeMap(map: Map<string, Set<string>>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const key of dedupeSorted(map.keys())) out.set(key, dedupeSorted(map.get(key) ?? []));
  return out;
}

function scanPatterns(clean: string, rxs: readonly RegExp[], path: string, into: Map<string, Set<string>>): void {
  for (const rx of rxs) {
    rx.lastIndex = 0;
    for (const m of clean.matchAll(rx)) {
      const name = m[1]?.trim();
      if (name !== undefined && name.length > 0) recordHit(into, name, path);
    }
  }
}

export function extractEventFacts(
  tree: SourceTree,
  options: {
    readonly producerPatterns?: readonly (string | RegExp)[];
    readonly consumerPatterns?: readonly (string | RegExp)[];
    readonly workerDefinePatterns?: readonly (string | RegExp)[];
    readonly workerStartPatterns?: readonly (string | RegExp)[];
    readonly sourceGlobs?: readonly string[];
    readonly bootstrapGlobs?: readonly string[];
    readonly testGlobs?: readonly string[];
  } = {},
): EventFacts {
  const producerRxs = (options.producerPatterns ?? DEFAULT_PRODUCERS).map(toRegExp);
  const consumerRxs = (options.consumerPatterns ?? DEFAULT_CONSUMERS).map(toRegExp);
  const defineRxs = (options.workerDefinePatterns ?? DEFAULT_WORKER_DEFINES).map(toRegExp);
  const startRxs = (options.workerStartPatterns ?? DEFAULT_WORKER_STARTS).map(toRegExp);
  const testGlobs = options.testGlobs ?? [], sourceGlobs = options.sourceGlobs ?? [], bootGlobs = options.bootstrapGlobs ?? [];
  const producers = new Map<string, Set<string>>(), consumers = new Map<string, Set<string>>();
  const definedWorkers = new Map<string, Set<string>>(), calledFns = new Map<string, Set<string>>();
  const startedWorkers = new Set<string>();

  for (const [rawPath, source] of tree) {
    const path = normalizeRelPath(rawPath);
    if ((!isSourcePath(path) && !path.endsWith('.sql')) || isTestPath(path, testGlobs)) continue;
    if (sourceGlobs.length > 0 && !matchesAnyGlob(path, sourceGlobs)) continue;
    const clean = path.endsWith('.sql') ? source : stripCodeComments(source);
    scanPatterns(clean, producerRxs, path, producers);
    scanPatterns(clean, consumerRxs, path, consumers);
    scanPatterns(clean, defineRxs, path, definedWorkers);
    if (bootGlobs.length === 0 || matchesAnyGlob(path, bootGlobs)) {
      for (const rx of startRxs) {
        rx.lastIndex = 0;
        for (const m of clean.matchAll(rx)) if (m[1] !== undefined && m[1].trim() !== '') startedWorkers.add(m[1].trim());
      }
    }
    for (const m of clean.matchAll(/\b((?:start|run)[A-Z][A-Za-z0-9_]*Worker)\s*\(/g)) {
      if (m[1] !== undefined) recordHit(calledFns, m[1], path);
    }
  }

  for (const [name, defFiles] of definedWorkers) {
    if (!/^(?:start|run)[A-Z][A-Za-z0-9_]*Worker$/.test(name)) continue;
    const callers = calledFns.get(name);
    if (callers !== undefined && [...callers].some((c) => (bootGlobs.length > 0 ? matchesAnyGlob(c, bootGlobs) : !defFiles.has(c)))) {
      startedWorkers.add(name);
    }
  }
  return { producers: finalizeMap(producers), consumers: finalizeMap(consumers), definedWorkers: finalizeMap(definedWorkers), startedWorkers };
}

export function checkEventQueueCoverage(tree: SourceTree, config: EventQueueCoverageConfig = {}): SeamReport {
  const shared = {
    producerPatterns: config.producerPatterns, consumerPatterns: config.consumerPatterns,
    workerDefinePatterns: config.workerDefinePatterns, workerStartPatterns: config.workerStartPatterns,
    bootstrapGlobs: config.bootstrapGlobs, testGlobs: config.testGlobs,
  };
  const current = extractEventFacts(tree, { ...shared, sourceGlobs: config.sourceGlobs });
  const legacy = config.legacyTree === undefined ? undefined : extractEventFacts(config.legacyTree, { ...shared, sourceGlobs: config.legacySourceGlobs });
  const extProd = new Set(config.externalProduced ?? []), extCons = new Set(config.externalConsumed ?? []), retired = new Set(config.retiredLegacyEvents ?? []);
  const total = current.producers.size + current.consumers.size + current.definedWorkers.size + current.startedWorkers.size + (legacy?.producers.size ?? 0);
  if (total === 0) {
    return seamReport(GATE, [], { producers: 0, consumers: 0, legacyProducers: 0, definedWorkers: 0, startedWorkers: 0 }, { inconclusive: true, summary: `INCONCLUSIVE ${GATE}: zero event producers, consumers, or workers discovered` });
  }
  const findings: SeamFinding[] = [];
  for (const ev of dedupeSorted(current.producers.keys())) {
    if (!current.consumers.has(ev) && !extCons.has(ev)) findings.push(seamFinding(GATE, 'orphan-producer', 'P1', ev, `event "${ev}" is produced in [${(current.producers.get(ev) ?? []).join(', ')}] with zero consumers`));
  }
  for (const ev of dedupeSorted(current.consumers.keys())) {
    if (!current.producers.has(ev) && !extProd.has(ev)) findings.push(seamFinding(GATE, 'orphan-consumer', 'P1', ev, `event "${ev}" is consumed in [${(current.consumers.get(ev) ?? []).join(', ')}] with zero producers`));
  }
  if (legacy !== undefined) {
    for (const ev of dedupeSorted(legacy.producers.keys())) {
      if (!current.producers.has(ev) && !retired.has(ev)) findings.push(seamFinding(GATE, 'legacy-producer-dropped', 'P0', ev, `legacy event producer "${ev}" (from [${(legacy.producers.get(ev) ?? []).join(', ')}]) was dropped in current tree`, { blocking: true }));
    }
  }
  for (const w of dedupeSorted(current.definedWorkers.keys())) {
    if (!current.startedWorkers.has(w)) findings.push(seamFinding(GATE, 'worker-never-started', 'P0', w, `worker "${w}" defined in [${(current.definedWorkers.get(w) ?? []).join(', ')}] is never started in production`, { blocking: true }));
  }
  return seamReport(GATE, findings, { producers: current.producers.size, consumers: current.consumers.size, legacyProducers: legacy?.producers.size ?? 0, definedWorkers: current.definedWorkers.size, startedWorkers: current.startedWorkers.size });
}

export function checkEventQueueCoverageAt(repoRoot: string, config: EventQueueCoverageConfig & { readonly legacyRoot?: string } = {}): SeamReport {
  const legacyTree = config.legacyRoot === undefined ? config.legacyTree : readSeamTree(config.legacyRoot);
  return checkEventQueueCoverage(readSeamTree(repoRoot), { ...config, legacyTree });
}
