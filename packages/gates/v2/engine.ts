// The gates-v2 engine: v1 gates (waiver markers off), expanded rules, import graph, live hosts, docs, and exemptions.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { isRecord, parseJson, strings } from '../../contract/contract.api.ts';
import { parseConfig } from '../config.ts';
import { runGates } from '../engine.ts';
import { asEntry, cachePathOf, entryKey, openContents, sameEveryDay, tidy, type CachedFile } from './cache.ts';
import { ciPhysicsFindings } from './ci-physics.ts';
import { CONFIG_FILE, headConfig, loadV2Config } from './config-v2.ts';
import { DISABLED_MARKER, applyExemptions, budgetFindings, excludeFindings, type Exemption } from './exemptions.ts';
import { passFiles, together, type Together } from './file-pass.ts';
import {
  buildGraphFromFacts, cycleFindings, deadExportFindings, layerFindings, loadedFrom, loading, readLayers, trackedIgnoredFindings, type Graph,
} from './layer-order.ts';
import { keptScan } from './kept-scan.ts';
import { astGrepOwner, astGrepRules, lintOwnersSplit } from './lint-owners.ts';
import { openPacks } from './packs.ts';
import { appendRuleEvents } from './rule-events.ts';
import { listSources } from './source.ts';
import { asFinding, tierOf, type Finding, type TierResult } from './types.ts';

type Env = Readonly<Record<string, string | undefined>>;
export interface V2Options {
  readonly repo: string; readonly today: string; readonly env?: Env; readonly paths?: ReadonlySet<string>;
  readonly v1?: boolean; /** The v1 scan runs beside this one: one run of the engine answers both. */ readonly together?: Together;
  readonly includeKitAstGrep?: boolean; readonly noCache?: boolean;
  /** Append gate outcomes at UTC midnight of today. Defaults to SISO_RULE_EVENTS=1. */
  readonly recordRuleEvents?: boolean;
  /** Only doctor executes guards. Return null on a strict pass, otherwise a short failure reason. */
  readonly runFastScar?: (file: string) => string | null;
}
export interface V2Result {
  readonly findings: readonly Finding[]; readonly suppressed: readonly Finding[]; readonly exemptions: readonly Exemption[];
  readonly tier: TierResult; readonly files: number; readonly trackedIgnored: readonly string[]; readonly v1Findings: number;
  readonly kitAstGrep: readonly Finding[]; readonly lexJsFiles: readonly { readonly file: string; readonly line: number }[];
  readonly allVisible: readonly string[]; readonly sizes: ReadonlyMap<string, number>; readonly scannedSet: ReadonlySet<string>;
  /** Who read how many files in this run: the engine, and after it the tools that word their own findings. */
  readonly read: { readonly engine: number; readonly astGrep: number; readonly oxlint: number };
}
function disableMarkers(v1: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const sub = (k: string, key: string): Record<string, unknown> => ({ ...(isRecord(v1[k]) ? v1[k] : {}), [key]: DISABLED_MARKER });
  return { ...v1, money: sub('money', 'exemptMarker'), roles: sub('roles', 'exemptMarker'), secrets: sub('secrets', 'allowMarker') };
}
function guardFile(repo: string, real: string, guard: string): string | null {
  if (!guard || isAbsolute(guard) || guard.includes('..')) return null;
  try {
    const file = realpathSync(join(repo, guard)), path = relative(real, file);
    return !isAbsolute(path) && !path.startsWith('..' + sep) && statSync(file).isFile() ? path.split(sep).join('/') : null;
  } catch { return null; }
}
function scarsFindings(repo: string, runFastScar: V2Options['runFastScar'], graph: Graph, entrypoints: readonly string[]): Finding[] {
  const scarPaths = ['SCARS.json', 'ops/memory/SCARS.json'].filter((rel) => existsSync(join(repo, rel)));
  if (scarPaths.length === 0) return [];
  const out: Finding[] = [], results = new Map<string, string | null>(), guardCache = new Map<string, string | null>();
  const wired = loading(graph, loadedFrom(graph, entrypoints)), real = realpathSync(repo);
  const push = (rule: string, file: string, line: number, message: string, fix: string): void => {
    out.push({ gate: 'v2/scars', rule, file, line, severity: 'error', kind: 'safety', see: 'packages/gates/v2/engine.ts', message, fix });
  };
  for (const rel of scarPaths) {
    const abs = join(repo, rel);
    let parsed: unknown;
    try { parsed = parseJson(readFileSync(abs, 'utf8')); } catch {
      push('scars/invalid-json', rel, 1, `${rel} is not valid JSON.`, 'Fix JSON syntax in the scars ledger.'); continue;
    }
    const list = isRecord(parsed) && Array.isArray(parsed['scars']) ? parsed['scars'] : null;
    if (list === null) {
      push('scars/invalid-schema', rel, 1, `${rel} must contain a "scars" array.`, 'Use { "schema": "siso.scars/1", "scars": [...] }.'); continue;
    }
    for (const [idx, item] of list.entries()) {
      const row = isRecord(item) ? item : {}, id = typeof row['id'] === 'string' && row['id'].trim() ? row['id'] : `scars[${idx}]`;
      const guard = typeof row['machineGuard'] === 'string' ? row['machineGuard'].trim() : '';
      const retire = typeof row['safeToDeleteWhen'] === 'string' ? row['safeToDeleteWhen'].trim() : '';
      let file: string | null;
      if (guardCache.has(guard)) file = guardCache.get(guard) ?? null;
      else { file = guardFile(repo, real, guard); guardCache.set(guard, file); }
      if (file === null) push('scars/missing-guard', rel, idx + 1,
        `scar ${id} has missing or invalid machineGuard "${guard}".`, 'Point machineGuard at an existing test, gate, or lint file in this repo.');
      else if (row['fast'] === true) {
        if (!/^[\w./@-]+\.(?:test|spec)\.[cm]?[jt]s$/.test(file)) push('scars/invalid-fast-guard', rel, idx + 1,
          `scar ${id} has invalid fast machineGuard "${guard}".`, 'Use a literal .test or .spec JS/TS path without spaces or glob characters.');
        else if (runFastScar) {
          if (!results.has(file)) results.set(file, runFastScar(file));
          const failure = results.get(file);
          if (failure) push('scars/fast-guard-failed', rel, idx + 1,
            `scar ${id} machineGuard "${guard}" failed strict-test-assert: ${failure}.`, 'Make every guard test run and pass without skips or todos.');
        }
      }
      if (file !== null && wired.size > 0 && row['guards'] !== 'tooling' && !wired.has(file)) {
        push('scars/guard-unwired', rel, idx + 1,
          `scar ${id} is guarded by ${file}, which loads no code that a production entry point loads: it stays green when the bug comes back.`,
          'Point machineGuard at a test of the code that runs, or set "guards": "tooling" when the scar is about CI, hooks or locks.');
      }
      if (!retire) push('scars/missing-retire-rule', rel, idx + 1,
        `scar ${id} lacks safeToDeleteWhen.`, 'Record when a stronger model or compiler check makes this scar safe to delete.');
    }
  }
  return out;
}

function byFile(findings: readonly Finding[]): Map<string, Finding[]> {
  const grouped = new Map<string, Finding[]>();
  for (const f of findings) {
    const group = grouped.get(f.file);
    if (group) group.push(f);
    else grouped.set(f.file, [f]);
  }
  return grouped;
}
export async function runV2(opts: V2Options): Promise<V2Result> {
  const env = opts.env ?? process.env, repo = opts.repo, cfg = loadV2Config(repo, env), src = listSources(repo, cfg.exclude, opts.paths);
  const layers = readLayers(repo), ignored = new Set(src.trackedIgnored);
  const bypass = opts.noCache || env['SISO_GATES_NO_CACHE'] === '1' || env['SISO_DOCTOR_NO_CACHE'] === '1';
  const dir = bypass || !src.files.length ? null : cachePathOf(repo, env, JSON.stringify([cfg.liveHosts, layers]));
  const merged = new Map<string, CachedFile>(), dirty: string[] = [], before = new Map<string, string>();
  const cache = dir ? { contents: openContents(dir, repo), packs: openPacks(dir) } : null, learned = new Map<string, unknown>();
  for (const f of src.files) {
    if (cache) {
      const content = cache.contents.of(f, src.stats.get(f), src.at), isIgnored = ignored.has(f);
      const kept = (day?: string): CachedFile | null => asEntry(cache.packs.get(entryKey(f, isIgnored, content, day)));
      const hit = kept() ?? kept(opts.today);
      before.set(f, content);
      if (hit) { merged.set(f, hit); continue; }
    }
    dirty.push(f);
  }
  // v1 also reads Git tracking, ignored lock files and fixture commands outside the selected source set.
  const run = opts.together ?? together();
  run.list(opts.paths ? null : src.unhidden);
  const keeping = run.asked.then((scan) => (scan && cache ? keptScan(scan, cache.packs.get, cache.contents.of, before) : null));
  const perFile = Promise.all([run.asked, keeping]).then(async ([scan, known]) => {
    const also = known?.scan ?? scan;
    const p = await passFiles({ repo, files: dirty, today: opts.today, liveHosts: cfg.liveHosts, layers, ruleDirs: astGrepRules.dirs, also });
    const read = { engine: p.said.size, astGrep: p.astGrep.length, oxlint: p.oxlint.length };
    return known ? { ...p, read, said: known.all(p.said), learned: known.learned(p.said) } : { ...p, read, learned: new Map<string, unknown>() };
  });
  run.give(perFile.then((p) => p.said));
  const v1Task: Promise<readonly Finding[]> = opts.v1 === false ? Promise.resolve([])
    : runGates(repo, parseConfig(disableMarkers(cfg.v1), CONFIG_FILE), {
      today: opts.today, ...(opts.paths ? { paths: opts.paths } : {}), read: run.read, listed: run.listed,
    }).then((r) => r.findings.map(asFinding).filter((x): x is Finding => x !== null));
  if (!opts.together) void v1Task.then(run.none, run.none);
  const [v1FindingsList, analysed, ownersDirty] = await Promise.all([v1Task, perFile, perFile.then((p) => lintOwnersSplit(repo, p, ignored))]);
  const ownByFile = byFile(ownersDirty.v2), kitByFile = byFile(ownersDirty.kit);
  for (const a of analysed.files) {
    const file = { js: a.jsFindings, ex: a.exemptions, exF: a.exemptionFindings, graph: a.graph, lexLine: a.lexJsLine,
      own: ownByFile.get(a.file) ?? [], kit: kitByFile.get(a.file) ?? [] };
    merged.set(a.file, file);
    // Kept only when the file still holds what was fingerprinted before it was analysed.
    const content = before.get(a.file);
    if (content !== undefined && cache?.contents.of(a.file) === content) {
      learned.set(entryKey(a.file, ignored.has(a.file), content, sameEveryDay(file) ? undefined : opts.today), file);
    }
  }
  for (const [key, answer] of analysed.learned) learned.set(key, answer);
  cache?.packs.add(learned); cache?.contents.save();
  if (dir && learned.size) tidy(dir);
  const jsFindings: Finding[] = [], exemptions: Exemption[] = [], exemptionFindings: Finding[] = [], ownerFindings: Finding[] = [];
  const kitAstGrep: Finding[] = [], lexJsFiles: { file: string; line: number }[] = [];
  for (const f of src.files) {
    const c = merged.get(f);
    if (!c) continue;
    jsFindings.push(...c.js); exemptions.push(...c.ex); exemptionFindings.push(...c.exF); ownerFindings.push(...c.own);
    if (opts.includeKitAstGrep) kitAstGrep.push(...c.kit);
    if (c.lexLine > 0) lexJsFiles.push({ file: f, line: c.lexLine });
  }
  const global: Finding[] = [...ciPhysicsFindings(repo, opts.paths, src.allVisible)];
  if (!opts.paths) {
    const graph = buildGraphFromFacts(repo, src.files, (f) => merged.get(f)?.graph ?? { imports: [], exports: [] });
    if (layers) jsFindings.push(...layerFindings(graph, layers));
    const hints = { visible: src.allVisible, declared: strings(cfg.v1['prodEntrypoints']) };
    jsFindings.push(...cycleFindings(graph), ...deadExportFindings(repo, graph, hints), ...scarsFindings(repo, opts.runFastScar, graph, hints.declared));
    const head = headConfig(repo);
    global.push(...budgetFindings(exemptions, cfg.exemptionsMax, head?.exemptionsMax ?? null, CONFIG_FILE),
      ...excludeFindings(cfg.exclude, head ? head.exclude : null, CONFIG_FILE));
  }
  const { kept, suppressed } = applyExemptions([...v1FindingsList, ...jsFindings, ...ownerFindings, ...trackedIgnoredFindings(src.trackedIgnored)], exemptions);
  const seen = new Set<string>();
  const unique = [...kept, ...exemptionFindings, ...global].filter((f) => {
    const k = `${f.file}:${f.line}:${f.rule}`; return seen.has(k) ? false : (seen.add(k), true);
  })
    .toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  if (opts.recordRuleEvents ?? env['SISO_RULE_EVENTS'] === '1') {
    // Doctor also runs kit-only rules. Owned matches already have a gate outcome, including exemptions.
    const kitOnly = kitAstGrep.filter(f => astGrepOwner(f.rule.slice('ast-grep/'.length)) === undefined);
    appendRuleEvents(repo, opts.today, [...unique, ...kitOnly], suppressed);
  }
  return { findings: unique, suppressed, exemptions, tier: tierOf(unique), files: src.files.length, trackedIgnored: src.trackedIgnored,
    read: analysed.read,
    v1Findings: v1FindingsList.length, kitAstGrep, lexJsFiles, allVisible: src.allVisible, sizes: src.sizes, scannedSet: new Set(src.files) };
}
