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

const PROD_CALL = String.raw`\b(?:emit|publish|enqueue|dispatch|sendEvent|addJob|pushEvent|enqueueEvent`
  + String.raw`|outbox\.insert|outbox\.add|eventBus\.emit)\s*\(\s*['"\x60]([A-Za-z][A-Za-z0-9_.:/-]*)['"\x60]`;
const CONS_CALL = String.raw`\b(?:on|subscribe|consume|handleEvent|registerHandler|registerConsumer|addEventHandler`
  + String.raw`|processJob|queue\.process|worker\.on|outbox\.handle|eventBus\.on|eventBus\.subscribe)`
  + String.raw`\s*\(\s*['"\x60]([A-Za-z][A-Za-z0-9_.:/-]*)['"\x60]`;

const DEFAULT_PRODUCERS: readonly RegExp[] = [
  new RegExp(PROD_CALL, 'g'),
  /\bevent(?:_type|Type|Name)?\s*[:=]\s*['"`]([A-Za-z][A-Za-z0-9_.:/-]*)['"`]/g,
  /\bINSERT\s+INTO\s+(?:[\w"]+\.)?outbox\b[\s\S]{0,200}?['"]([A-Za-z][A-Za-z0-9_.:/-]*)['"]/gi,
];
const DEFAULT_CONSUMERS: readonly RegExp[] = [new RegExp(CONS_CALL, 'g')];
const DEFAULT_WORKER_DEFINES: readonly RegExp[] = [
  /\b(?:defineWorker|createWorker|registerWorker)\s*\(\s*['"`]([A-Za-z][A-Za-z0-9_.:/-]*)['"`]/g,
  /\bexport\s+(?:async\s+)?function\s+((?:start|run)[A-Z][A-Za-z0-9_]*Worker)\s*\(/g,
  /\bexport\s+const\s+((?:start|run)[A-Z][A-Za-z0-9_]*Worker)\s*=/g,
];
const DEFAULT_WORKER_STARTS: readonly RegExp[] = [
  /\b(?:startWorker|launchWorker|spawnWorker|runWorker|bootWorker)\s*\(\s*['"`]([A-Za-z][A-Za-z0-9_.:/-]*)['"`]/g,
  /\b((?:start|run)[A-Z][A-Za-z0-9_]*Worker)\s*\(/g,
];

function record(map: Map<string, Set<string>>, key: string, file: string): void {
  const bucket = map.get(key);
  if (bucket !== undefined) bucket.add(file);
  else map.set(key, new Set([file]));
}

function finalizeMap(map: Map<string, Set<string>>): Map<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  for (const key of dedupeSorted(map.keys())) out.set(key, dedupeSorted(map.get(key) ?? []));
  return out;
}

function collectMatches(code: string, patterns: readonly RegExp[]): string[] {
  const hits: string[] = [];
  for (const rx of patterns) {
    rx.lastIndex = 0;
    for (const m of code.matchAll(rx)) {
      const value = m[1]?.trim();
      if (value !== undefined && value.length > 0) hits.push(value);
    }
  }
  return hits;
}

export function extractEventFacts(tree: SourceTree, config: EventQueueCoverageConfig = {}): EventFacts {
  const prodRx = (config.producerPatterns ?? DEFAULT_PRODUCERS).map(toRegExp);
  const consRx = (config.consumerPatterns ?? DEFAULT_CONSUMERS).map(toRegExp);
  const defRx = (config.workerDefinePatterns ?? DEFAULT_WORKER_DEFINES).map(toRegExp);
  const startRx = (config.workerStartPatterns ?? DEFAULT_WORKER_STARTS).map(toRegExp);
  const sourceGlobs = config.sourceGlobs ?? [], bootGlobs = config.bootstrapGlobs ?? [], testGlobs = config.testGlobs ?? [];
  const producers = new Map<string, Set<string>>(), consumers = new Map<string, Set<string>>();
  const definedWorkers = new Map<string, Set<string>>(), calledFns = new Map<string, Set<string>>();
  const startedWorkers = new Set<string>();

  for (const rawPath of dedupeSorted(tree.keys())) {
    const path = normalizeRelPath(rawPath);
    if (!isSourcePath(path) || isTestPath(path, testGlobs)) continue;
    if (sourceGlobs.length > 0 && !matchesAnyGlob(path, sourceGlobs)) continue;
    const code = stripCodeComments(tree.get(rawPath) ?? '');
    for (const ev of collectMatches(code, prodRx)) record(producers, ev, path);
    for (const ev of collectMatches(code, consRx)) record(consumers, ev, path);
    for (const w of collectMatches(code, defRx)) record(definedWorkers, w, path);
    const inBoot = bootGlobs.length === 0 || matchesAnyGlob(path, bootGlobs);
    for (const rx of startRx) {
      rx.lastIndex = 0;
      for (const m of code.matchAll(rx)) {
        const w = m[1]?.trim();
        if (w === undefined || w.length === 0) continue;
        const prefix = code.slice(Math.max(0, m.index - 24), m.index);
        if (/\bfunction\s+$/.test(prefix)) continue;
        if (/^(?:start|run)[A-Z][A-Za-z0-9_]*Worker$/.test(w)) record(calledFns, w, path);
        else if (inBoot) startedWorkers.add(w);
      }
    }
  }

  for (const [name, defFiles] of definedWorkers) {
    if (!/^(?:start|run)[A-Z][A-Za-z0-9_]*Worker$/.test(name)) continue;
    const callers = calledFns.get(name);
    if (callers !== undefined && [...callers].some((c) => (bootGlobs.length > 0 ? matchesAnyGlob(c, bootGlobs) : !defFiles.has(c)))) {
      startedWorkers.add(name);
    }
  }
  return {
    producers: finalizeMap(producers),
    consumers: finalizeMap(consumers),
    definedWorkers: finalizeMap(definedWorkers),
    startedWorkers,
  };
}

export function checkEventQueueCoverage(tree: SourceTree, config: EventQueueCoverageConfig = {}): SeamReport {
  const current = extractEventFacts(tree, config);
  const legacy = config.legacyTree === undefined
    ? undefined
    : extractEventFacts(config.legacyTree, {
      ...config,
      ...(config.legacySourceGlobs === undefined ? {} : { sourceGlobs: config.legacySourceGlobs }),
    });
  const extProd = new Set(config.externalProduced ?? []);
  const extCons = new Set(config.externalConsumed ?? []);
  const retired = new Set(config.retiredLegacyEvents ?? []);
  const total = current.producers.size + current.consumers.size + current.definedWorkers.size + current.startedWorkers.size + (legacy?.producers.size ?? 0);
  if (total === 0) {
    return seamReport(
      GATE, [],
      { producers: 0, consumers: 0, legacyProducers: 0, definedWorkers: 0, startedWorkers: 0 },
      { inconclusive: true, summary: `INCONCLUSIVE ${GATE}: zero event producers, consumers, or workers discovered` },
    );
  }
  const findings: SeamFinding[] = [];
  for (const ev of dedupeSorted(current.producers.keys())) {
    if (!current.consumers.has(ev) && !extCons.has(ev)) {
      const files = (current.producers.get(ev) ?? []).join(', ');
      findings.push(seamFinding(GATE, 'orphan-producer', 'P1', ev, `event "${ev}" is produced in [${files}] with zero consumers`));
    }
  }
  for (const ev of dedupeSorted(current.consumers.keys())) {
    if (!current.producers.has(ev) && !extProd.has(ev)) {
      const files = (current.consumers.get(ev) ?? []).join(', ');
      findings.push(seamFinding(GATE, 'orphan-consumer', 'P1', ev, `event "${ev}" is consumed in [${files}] with zero producers`));
    }
  }
  if (legacy !== undefined) {
    for (const ev of dedupeSorted(legacy.producers.keys())) {
      if (!current.producers.has(ev) && !retired.has(ev)) {
        const files = (legacy.producers.get(ev) ?? []).join(', ');
        findings.push(seamFinding(
          GATE, 'legacy-producer-dropped', 'P0', ev,
          `legacy event producer "${ev}" (from [${files}]) was dropped in current tree`,
          { blocking: true },
        ));
      }
    }
  }
  for (const w of dedupeSorted(current.definedWorkers.keys())) {
    if (!current.startedWorkers.has(w)) {
      const files = (current.definedWorkers.get(w) ?? []).join(', ');
      findings.push(seamFinding(
        GATE, 'worker-never-started', 'P0', w,
        `worker "${w}" defined in [${files}] is never started in production`,
        { blocking: true },
      ));
    }
  }
  return seamReport(GATE, findings, {
    producers: current.producers.size,
    consumers: current.consumers.size,
    legacyProducers: legacy?.producers.size ?? 0,
    definedWorkers: current.definedWorkers.size,
    startedWorkers: current.startedWorkers.size,
  });
}

export function checkEventQueueCoverageAt(
  repoRoot: string,
  config: EventQueueCoverageConfig & { readonly legacyRoot?: string } = {},
): SeamReport {
  const legacyTree = config.legacyRoot === undefined ? config.legacyTree : readSeamTree(config.legacyRoot);
  return checkEventQueueCoverage(readSeamTree(repoRoot), {
    ...config,
    ...(legacyTree === undefined ? {} : { legacyTree }),
  });
}
