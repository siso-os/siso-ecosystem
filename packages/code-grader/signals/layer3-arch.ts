// Layer 3 · Architecture, boundaries & reachability (14 signals). Every production file should be reached from an
// entrypoint, every slice entered through its front door, and the pure core kept free of I/O.
import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { byCount, byParts, byRatio, cyclesOf, isFrontDoor, isRecord, lineOf, na, out, plaintextSecrets, round2, scan, sha256File } from '../kit/index.ts';
import type { Facts, Hit, Signal } from '../kit/index.ts';
import { CORE_PATH, def } from './def.ts';

function sliceOf(f: Facts, rel: string): string | null {
  const parts = rel.split('/');
  return parts.length >= 3 && f.config.sliceRoots.includes(parts[0] ?? '') ? `${parts[0] ?? ''}/${parts[1] ?? ''}` : null;
}

function deadExports(f: Facts): { readonly total: number; readonly dead: Hit[] } {
  const g = f.graph();
  const used = new Map<string, Set<string>>();
  const starred = new Set<string>();
  for (const e of g.edges) {
    if (e.to === null) continue;
    if (e.star) starred.add(e.to);
    const set = used.get(e.to) ?? new Set<string>();
    for (const n of e.names) set.add(n);
    used.set(e.to, set);
  }
  const entries = new Set(g.entries);
  let total = 0;
  const dead: Hit[] = [];
  const re = /\bexport\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|class|abstract\s+class|interface|type|enum)\s+([\w$]+)/g;
  for (const file of f.prod) {
    if (entries.has(file.rel) || starred.has(file.rel)) continue;
    for (const m of file.code.matchAll(re)) {
      total += 1;
      if (!(used.get(file.rel)?.has(m[1] ?? '') ?? false)) dead.push({ file: file.rel, line: lineOf(file, m.index) });
    }
  }
  return { total, dead };
}

/** RFC 2606 / 6761 reserved names, systemd template units (@name.service), retina assets (@2x.png) & git/noreply. */
const RESERVED_MAIL = new RegExp(
  [
    /@(?:[\w-]+\.)*(?:example\.(?:com|org|net)|[\w-]+\.(?:test|example|invalid|localhost)|test|localhost|example)$/.source,
    /users\.noreply\.|@[\w-]+\.(?:service|socket|timer|target|mount|path|slice|scope|png|jpe?g|webp|svg|gif)$/.source,
    /^(?:git|noreply|no-reply|user:pw)@/.source,
  ].join('|'),
  'i',
);

function sortedPaths(lines: readonly string[]): boolean {
  return lines.every((p, i) => i === 0 || (lines[i - 1] ?? '') <= p);
}

export const LAYER3: readonly Signal[] = [
  def(3, 1, 'entry-reachability', 'Production files reached from an entrypoint', '>= 95% (0 at 50%)',
    'Wire each unreached file into an entrypoint (bin/, package main/exports, a main-guard) or delete it.', (f) => {
      if (f.prod.length === 0) return na('no production TypeScript');
      const g = f.graph();
      const miss = f.prod.filter((x) => !g.reached.has(x.rel));
      const r = (f.prod.length - miss.length) / f.prod.length;
      return out((r - 0.5) / 0.45, `${f.prod.length - miss.length}/${f.prod.length} reached (${round2(r * 100)}%)`, miss.map((x) => ({ file: x.rel,
        line: 1 })), miss.length);
    }),
  def(3, 2, 'orphan-modules', 'Orphan modules (imported by nothing, not an entry)', '0 (0 score at 20)',
    'Delete orphan modules or import them from the code that should use them.', (f) => {
      const g = f.graph();
      const entries = new Set(g.entries);
      const orphans = f.prod.filter((x) => (g.inbound.get(x.rel) ?? 0) === 0 && !entries.has(x.rel));
      return byCount(orphans.map((x) => ({ file: x.rel, line: 1 })), 20, 'orphan modules');
    }),
  def(3, 3, 'deep-imports', 'Cross-slice deep imports (past a slice front door)', '0',
    'Import another slice only through its front door (index.ts / mod.ts / *.api.ts); export what you need there.', (f) => {
      const g = f.graph();
      const bad = g.edges.filter((e) => {
        const a = sliceOf(f, e.from);
        const b = e.to === null ? null : sliceOf(f, e.to);
        return f.byRel.get(e.from)?.kind === 'prod' && a !== null && b !== null && a !== b && e.to !== null && !(isFrontDoor(e.to, f.config.frontDoors) &&
          posix.dirname(e.to).split('/').length <= 3);
      });
      return byCount(bad.map((e) => ({ file: e.from, line: e.line })), 10, 'deep imports');
    }),
  def(3, 4, 'dead-exports', 'Exports nothing imports', '< 5% dead (0 at 30%)',
    'Delete unused exports or make them file-local.', (f) => {
      const d = deadExports(f);
      if (d.total === 0) return na('no named exports');
      const share = d.dead.length / d.total;
      return out(1 - share / 0.3, `${d.dead.length}/${d.total} exports unused (${round2(share * 100)}%)`, d.dead, d.dead.length);
    }),
  def(3, 5, 'prod-stubs', 'Production stubs (null-returning ports, not-wired flags, not-implemented throws)', '0',
    'Wire the real adapter or delete the port; a stub in production is a feature that silently does nothing.', (f) =>
      byCount(scan(f.prod.filter((x) => !x.ui),
        new RegExp([
          /[:=]\s*\(\)\s*=>\s*null\b(?!\s*[|&?])|\bNOT_WIRED\b|\bNOT_IMPLEMENTED\b/.source,
          /\bthrow\s+new\s+Error\s*\(\s*['"`](?:not implemented|todo|stub|unimplemented)\b/.source,
        ].join('|'), 'gi'), 'noComments'), 5, 'stubs')),
  def(3, 6, 'slice-cycles', 'Circular dependencies between slices/packages', '0',
    'Invert the dependency (move the shared contract down) so the slice graph is a DAG.', (f) => {
      const next = new Map<string, Set<string>>();
      for (const e of f.graph().edges) {
        const a = sliceOf(f, e.from);
        const b = e.to === null ? null : sliceOf(f, e.to);
        if (a !== null && b !== null && a !== b && !e.typeOnly) next.set(a, (next.get(a) ?? new Set<string>()).add(b));
      }
      const slices = [...new Set(f.code.map((x) => sliceOf(f, x.rel)).filter((s): s is string => s !== null))].toSorted();
      if (slices.length < 2) return na('fewer than 2 slices');
      const cycles = cyclesOf(slices, (s) => [...(next.get(s) ?? [])].toSorted());
      return byCount(cycles.map((c) => ({ file: c.join(' <-> '), line: 0 })), 3, 'slice cycles');
    }),
  def(3, 7, 'core-purity', 'Core/domain code importing I/O, bin or adapters', '0',
    'Keep core pure: pass ports in; only the shell imports fs/net/http/child_process and adapters.', (f) => {
      const core = f.code.filter((x) => CORE_PATH.test(x.rel) && x.kind === 'prod');
      if (core.length === 0) return na('no core/domain folders');
      const bad = f.graph().edges.filter((e) => CORE_PATH.test(e.from) && e.to !== null &&
        /(?:^|\/)(?:io|bin|adapters?|infra|shell|cli|server|http)\//.test(e.to));
      const node = scan(core, /\bfrom\s*['"](?:node:)?(?:fs|fs\/promises|net|http|https|http2|child_process|dgram|cluster)['"]/g, 'noComments');
      return byCount([...bad.map((e) => ({ file: e.from, line: e.line })), ...node], 3, 'impure core imports');
    }),
  def(3, 8, 'agents-md-cap', 'AGENTS.md / slice contracts <= 4096 bytes', '100%',
    'Trim each AGENTS.md to its contract; move history and detail to linked docs.', (f) => {
      const docs = f.files.filter((x) => x.base === 'AGENTS.md' && x.kind !== 'fixture');
      const big = docs.filter((x) => x.bytes > 4096);
      return byRatio(docs.length - big.length, docs.length, 'AGENTS.md within 4 KiB', big.map((x) => ({ file: x.rel, line: x.bytes })));
    }),
  def(3, 9, 'kernel-zero-deps', 'Zero npm dependencies in kernel/core/contract packages', '100%',
    'Move the dependency to an adapter package; the kernel imports only the standard library.', (f) => {
      const pkgs = f.files.filter((x) => x.base === 'package.json' && x.kind !== 'fixture' &&
        /(?:^|[-/])(?:kernel|core|contract|contracts|domain|pure)\/package\.json$/.test(x.rel));
      const bad = pkgs.filter((x) => {
        const j = f.json(x.rel);
        const deps = isRecord(j) ? j['dependencies'] : undefined;
        return isRecord(deps) && Object.keys(deps).length > 0;
      });
      return byRatio(pkgs.length - bad.length, pkgs.length, 'kernel packages dependency-free', bad.map((x) => ({ file: x.rel, line: 1 })));
    }),
  def(3, 10, 'secret-scan', 'Known-format secrets in source, config and docs', '0',
    'Remove and rotate the secret; load it from the environment or a secret store.', (f) =>
      byCount(plaintextSecrets(f), 1, 'secrets')),
  def(3, 11, 'live-host-email-leaks', 'Hard-coded live hosts and personal emails in code', '0',
    'Read hosts from config; use example.com addresses in code and tests.', (f) => {
      const email = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/gi;
      const mails = f.code.flatMap((x) => [...x.noComments.matchAll(email)].filter((m) => !RESERVED_MAIL.test(m[0])).map((m) => ({ file: x.rel, line: lineOf(x,
        m.index) })));
      const hosts = f.config.liveHosts.flatMap((h) => f.code.flatMap((x) => (x.noComments.includes(h) ? [{ file: x.rel, line: lineOf(x,
        x.noComments.indexOf(h)) }] : [])));
      return byCount([...mails, ...hosts], 10, 'host/email leaks');
    }),
  def(3, 12, 'kit-lock-drift', 'kit.lock drift (installed kit files vs recorded hashes)', '0 drift',
    'Re-run the kit sync so every installed file matches kit.lock again.', (f) => {
      const lock = f.json('kit.lock');
      const files = isRecord(lock) && isRecord(lock['files']) ? lock['files'] : null;
      if (files === null) return na('no kit.lock');
      const pairs = Object.entries(files).filter((e): e is [string, string] => typeof e[1] === 'string');
      const drift = pairs.filter(([p, h]) => !existsSync(join(f.root, p)) || sha256File(join(f.root, p)) !== h);
      return byRatio(pairs.length - drift.length, pairs.length, 'kit files match kit.lock', drift.map(([p]) => ({ file: p, line: 0 })));
    }),
  def(3, 13, 'deterministic-manifests', 'Deterministic manifests (lockfile for deps, sorted LOCK.sha256 entries)', 'all',
    'Commit the package lockfile and write LOCK.sha256 entries sorted by path.', (f) => {
      const pkgs = f.files.filter((x) => x.base === 'package.json' && x.kind !== 'fixture').map((x) => f.json(x.rel));
      const hasDeps = pkgs.some((j) => isRecord(j) && ['dependencies', 'devDependencies'].some((k) => isRecord(j[k]) && Object.keys(j[k]).length > 0));
      const locks = f.files.filter((x) => x.base === 'LOCK.sha256' && x.kind !== 'fixture');
      if (!hasDeps && locks.length === 0) return na('no dependencies and no LOCK.sha256');
      const lockfile = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'].some((n) => existsSync(join(f.root, n)));
      const unsorted = locks.filter((l) => !sortedPaths(l.text.split('\n').filter((s) => /^[0-9a-f]{64}\s/.test(s)).map((s) => s.replace(/^[0-9a-f]{64}\s+\*?/,
        ''))));
      return byParts([!hasDeps || lockfile, unsorted.length === 0], 'manifest checks', unsorted.map((x) => ({ file: x.rel, line: 1 })));
    }),
  def(3, 14, 'slice-budget', 'Slices within their LOC budget', '100% (default 12000 prod LOC per slice)',
    'Split an over-budget slice into two slices with a contract between them.', (f) => {
      const loc = new Map<string, number>();
      for (const x of f.prod) {
        const s = sliceOf(f, x.rel);
        if (s !== null) loc.set(s, (loc.get(s) ?? 0) + x.loc);
      }
      const over = [...loc].filter(([, n]) => n > f.config.sliceBudgetLoc);
      return byRatio(loc.size - over.length, loc.size, 'slices within budget', over.map(([s, n]) => ({ file: s, line: n })));
    }),
];
