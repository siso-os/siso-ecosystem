// slice-layout: the directory is the slice, the layer is a filename suffix (F1 §1.3). A slice is the deepest directory
// that holds a manifest (slice.json, module.json) or matches a `layout.slices` glob, so the rule sees every file under a
// configured root. Imports are resolved through
// relative paths, tsconfig paths and workspace package names, so package and alias imports are checked too.
//   layout/deep-import        another slice is entered past its door (index.*, *.api.*, the package entry)
//   layout/cross-process      one process root (apps/<a>) imports another's file; share it through a shared root
//   layout/pure-imports-impure, layout/pure-io-import, layout/pure-ambient
//                             a pure file (core/, plan.ts, *-core.ts, *.core.ts) reaches I/O, an impure file, the clock,
//                             randomness, timers or process state; type-only imports are free
//   layout/layer-order        suffix order contract < core < store < shell < ui: a lower layer imports a higher one
//   layout/unresolved-import  a relative or workspace import that names no file (warn)
//   layout/outside-slice      a source file in no slice (warn): extend `layout.slices` or add a manifest
//   layout/slice-budget       a slice's non-test code lines (comments and blanks stripped) pass `layout.sliceBudgetCodeLoc`
//                             (info: advisory, never lowers the Trust Tier): consider splitting the slice by capability
// Colocated tests may reach their own and (with testsMayReachInternals) other slices' internals. Findings here are
// rewrite-kind, so frozen files are skipped.
import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { globMatcher } from '../../scan/index.ts';
import type { FileFacts } from '../../scan/index.ts';
import { finder } from '../types.ts';
import type { Finding, Gate, GateContext, GateOutput } from '../types.ts';

const ID = 'slice-layout';
const SEE = 'packages/gates/gates/slice-layout.ts';
const BUILTINS = new Set(['assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'crypto', 'dgram', 'dns',
  'events', 'fs', 'fs/promises', 'http', 'http2', 'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks', 'process',
  'readline', 'repl', 'stream', 'string_decoder', 'timers', 'tls', 'tty', 'url', 'util', 'v8', 'vm', 'worker_threads', 'zlib']);
const LAYERS = ['contract', 'core', 'store', 'shell', 'ui'] as const;
const CODE_SPEC = /(?:\.[cm]?[jt]sx?|\/|^[^.]*|\.\.?)$/;
const CONTRACT_DIR = /(?:^|\/)contracts?\//;

/** The layer a filename suffix names, as a rank, or -1. `-core.ts` counts as core. */
function layerOf(path: string): number {
  const base = path.slice(path.lastIndexOf('/') + 1);
  for (let k = 0; k < LAYERS.length; k++) {
    const l = LAYERS[k] ?? '';
    if (base.includes(`.${l}.`) || (l === 'core' && /-core\.[cm]?[jt]sx?$/.test(base))) return k;
  }
  return -1;
}

const ancestors = (path: string): string[] => {
  const out: string[] = [];
  let d = posix.dirname(path);
  while (d !== '.' && d !== '/' && d !== '') {
    out.push(d);
    d = posix.dirname(d);
  }
  return out;
};

export interface SliceMap {
  readonly sliceOf: (path: string) => string | null;
  readonly processOf: (path: string) => string | null;
  readonly manifestDirs: ReadonlySet<string>;
}

function sliceMap(ctx: GateContext): SliceMap & { readonly hasManifestAncestor: (dir: string) => boolean } {
  const { layout } = ctx.config;
  const manifestNames = new Set(layout.manifests);
  const manifestDirs = new Set<string>();
  for (const p of ctx.scan.listed) {
    const slash = p.lastIndexOf('/');
    if (slash > 0 && manifestNames.has(p.slice(slash + 1))) manifestDirs.add(p.slice(0, slash));
  }
  const isSliceDir = globMatcher(layout.slices, true);
  const isSlice = (d: string): boolean => manifestDirs.has(d) || isSliceDir(d);
  const isProcess = globMatcher(layout.processRoots, true);
  const memo = new Map<string, string | null>();
  const pmemo = new Map<string, string | null>();
  const manifestAncestorCache = new Map<string, boolean>();
  const hasManifestAncestor = (dir: string): boolean => {
    if (manifestDirs.size === 0 || dir === '.' || dir === '/' || dir === '') return false;
    const hit = manifestAncestorCache.get(dir);
    if (hit !== undefined) return hit;
    const found = manifestDirs.has(dir) || hasManifestAncestor(posix.dirname(dir));
    manifestAncestorCache.set(dir, found);
    return found;
  };
  const deepest = (path: string, test: (d: string) => boolean, cache: Map<string, string | null>): string | null => {
    const dir = path.slice(0, path.lastIndexOf('/') + 1);
    const hit = cache.get(dir);
    if (hit !== undefined) return hit;
    const found = ancestors(path).find(test) ?? null;
    cache.set(dir, found);
    return found;
  };
  return {
    sliceOf: (p) => deepest(p, isSlice, memo),
    processOf: (p) => deepest(p, isProcess, pmemo),
    manifestDirs,
    hasManifestAncestor,
  };
}

export const sliceLayout: Gate = {
  id: ID,
  see: SEE,
  run(ctx): GateOutput {
    const { layout } = ctx.config;
    const find = finder(ID, SEE);
    const findings: Finding[] = [];
    const { sliceOf, processOf, manifestDirs, hasManifestAncestor } = sliceMap(ctx);
    const ranks = new Map<string, number>(); // one file is imported from many
    const rankOf = (t: string): number => { let r = ranks.get(t); if (r === undefined) ranks.set(t, r = layerOf(t)); return r; };
    const isDoorName = globMatcher(layout.doors);
    const isPureRaw = globMatcher(layout.pureGlobs);
    const pureAllow = new Set(layout.pureAllowImports);
    const doorCache = new Map<string, boolean>();
    const pureCache = new Map<string, boolean>();
    const contractCache = new Map<string, boolean>();
    const isDoor = (t: string): boolean => {
      let v = doorCache.get(t);
      if (v === undefined) doorCache.set(t, v = isDoorName(t) || ctx.scan.entries.has(t));
      return v;
    };
    const isPure = (t: string): boolean => {
      let v = pureCache.get(t);
      if (v === undefined) pureCache.set(t, v = isPureRaw(t));
      return v;
    };
    const isContract = (t: string): boolean => {
      let v = contractCache.get(t);
      if (v === undefined) contractCache.set(t, v = rankOf(t) === 0 || CONTRACT_DIR.test(t));
      return v;
    };
    const sources = ctx.scan.files.filter((f) => f.kind === 'source' || f.kind === 'bundle');
    const budget = new Map<string, number>();
    let inSlice = 0;
    let inManifest = 0;
    let edges = 0;
    let resolved = 0;
    let external = 0;
    let missing = 0;
    for (const f of sources) {
      const sf = sliceOf(f.path);
      const fromDir = posix.dirname(f.path);
      if (sf) {
        inSlice++;
        if (manifestDirs.has(sf) || hasManifestAncestor(fromDir)) inManifest++;
        if (!f.isTest) budget.set(sf, (budget.get(sf) ?? 0) + f.codeLoc);
      } else {
        findings.push(find({ rule: 'layout/outside-slice', file: f.path, line: 1, severity: 'warn', message: 'this source file is in no slice',
          fix: 'Move it into a slice directory, add a slice.json beside it, or add its directory to layout.slices.' }));
      }
      checkFile(f, sf, fromDir);
    }
    let maxSliceCodeLoc = 0;
    for (const [slice, codeLoc] of budget) {
      maxSliceCodeLoc = Math.max(maxSliceCodeLoc, codeLoc);
      if (codeLoc > layout.sliceBudgetCodeLoc) {
        findings.push(find({ rule: 'layout/slice-budget', file: slice, line: 1, severity: 'info',
          message: `slice holds ${codeLoc} code lines of non-test source (advisory budget ${layout.sliceBudgetCodeLoc})`,
          fix: 'Consider splitting the slice by capability; never split a file only to pass a size line.' }));
      }
    }
    return {
      findings,
      metrics: {
        sourceFiles: sources.length,
        inSlice,
        coveragePct: sources.length ? Math.round((inSlice / sources.length) * 10000) / 100 : 100,
        inManifestSlice: inManifest,
        slices: budget.size,
        edges,
        resolvedEdges: resolved,
        externalEdges: external,
        unresolvedEdges: missing,
        maxSliceCodeLoc,
      },
    };

    function checkFile(f: FileFacts, sf: string | null, fromDir: string): void {
      const pure = isPure(f.path);
      const pf = processOf(f.path);
      const rankF = rankOf(f.path);
      if (pure) {
        for (const a of f.ambient) {
          findings.push(find({ rule: 'layout/pure-ambient', file: f.path, line: a.line, message: `pure file reads ${a.detail}`,
            fix: 'Take the time, random seed or setting as an argument; the shell reads it and passes it in.' }));
        }
      }
      for (const imp of f.imports) {
        // Workspace aliases and relative edges need the full resolver. Explicit node imports
        // have the same target in the file-local pass and the repository pass.
        if (ctx.fileLocal && !imp.spec.startsWith('node:')) continue;
        edges++;
        const r = ctx.scan.resolve(f.path, imp.spec);
        if (r.kind === 'external') {
          external++;
          if (!pure || imp.typeOnly || pureAllow.has(r.name)) continue;
          const builtin = r.name.startsWith('node:') || BUILTINS.has(r.name);
          findings.push(find({ rule: 'layout/pure-io-import', file: f.path, line: imp.line,
            message: `pure file imports ${builtin ? 'node builtin' : 'package'} ${r.name}`,
            fix: 'Keep I/O in the shell: pass the result in, or list a pure package in layout.pureAllowImports.' }));
          continue;
        }
        if (r.kind === 'missing') {
          missing++;
          // A relative import of a file the scan excluded (fixtures/**) names a real file: not unresolved.
          if (CODE_SPEC.test(imp.spec) && !(imp.spec.startsWith('.') && existsSync(join(ctx.root, fromDir, imp.spec)))) {
            findings.push(find({ rule: 'layout/unresolved-import', file: f.path, line: imp.line, severity: 'warn', kind: 'safety',
              message: `import "${imp.spec}" names no file in this tree`, fix: 'Point it at a file that exists, or remove it.' }));
          }
          continue;
        }
        resolved++;
        const t = r.path;
        const st = sliceOf(t);
        const pt = processOf(t);
        if (pf && pt && pf !== pt) {
          findings.push(find({ rule: 'layout/cross-process', file: f.path, line: imp.line, message: `${pf} imports ${t} from process root ${pt}`,
            fix: `Move what both need into a shared root (${layout.sharedRoots.join(', ') || 'packages/*'}) and import it from there.` }));
        } else if (st && st !== sf && !isDoor(t) && !(f.isTest && layout.testsMayReachInternals)) {
          findings.push(find({ rule: 'layout/deep-import', file: f.path, line: imp.line, message: `reaches into ${st} past its door: ${t}`,
            fix: `Import from ${st}'s door (index.* or *.api.*), exporting what you need there.` }));
        }
        if (pure && !imp.typeOnly && !isPure(t) && !isContract(t) && !t.endsWith('.json')) {
          findings.push(find({ rule: 'layout/pure-imports-impure', file: f.path, line: imp.line, message: `pure file imports impure ${t}`,
            fix: 'Import only pure files and contracts here (type-only imports are free); move the I/O call to the shell.' }));
        }
        const rankT = rankOf(t);
        if (rankF >= 0 && rankT > rankF) {
          findings.push(find({ rule: 'layout/layer-order', file: f.path, line: imp.line,
            message: `${LAYERS[rankF]} file imports ${LAYERS[rankT]} file ${t}`,
            fix: 'Order is contract < core < store < shell < ui: depend downward only; invert with an argument or an effect.' }));
        }
      }
    }
  },
};
