// Layer 4 · Schema, migrations, contracts & wire integrity (part 2: the wire side, signals 8-15).
import { posix } from 'node:path';
import { byCount, byParts, byRatio, firstHit, hitsIn, isFrontDoor, lineOf, na, out, round2, scan } from '../kit/index.ts';
import type { Facts, Hit, Signal, SourceFile } from '../kit/index.ts';
import { def } from './def.ts';
import { clientCalls, manifestFiles, manifestPaths, routeMatches, serverFiles, serverRoutes } from './routes.ts';

const CONTRACT_DIR = /^(?:contract|contracts|wire|api-contracts?|protocol)$/;

/** Zero-dependency repos declare a unit by manifest instead of package.json (WH-04). */
const SLICE_MANIFEST = /^(?:slice|module)\.json$/;

/**
 * A slice is a package when it has a package.json, or (no-manifest monorepos) a top-level `<sliceRoot>/<name>/` holding a
 * front door or a slice.json / module.json manifest. A nested slice named wire/contract is not a package (WH-04).
 */
function isPackageMarker(f: Facts, rel: string, base: string): boolean {
  if (base === 'package.json') return true;
  const parts = rel.split('/');
  if (parts.length !== 3 || !f.config.sliceRoots.includes(parts[0] ?? '')) return false;
  return SLICE_MANIFEST.test(base) || isFrontDoor(rel, f.config.frontDoors);
}

function contractDirs(f: Facts): Set<string> {
  const marked = f.files.filter((x) => x.kind !== 'fixture' && isPackageMarker(f, x.rel, x.base));
  return new Set(marked.map((x) => posix.dirname(x.rel)).filter((d) => CONTRACT_DIR.test(posix.basename(d))));
}

// L4.12: a `FOR UPDATE` row lock is guarded when SKIP LOCKED or NOWAIT follows it, after an optional `OF t, u` target
// list (`FOR UPDATE OF j SKIP LOCKED` is guarded). `CREATE POLICY p ON t [AS PERMISSIVE|RESTRICTIVE] FOR UPDATE` is
// row-security DDL naming the command the policy covers: it takes no lock and is never a finding (WB-18).
const LOCK_GUARD = /^(?:\s+OF\s+[\w."]+(?:\s*,\s*[\w."]+)*)?\s+(?:SKIP\s+LOCKED|NOWAIT)\b/;
const POLICY_HEAD = /\bCREATE\s+POLICY\b[\s\S]*\bON\s+[\w."]+\s*(?:AS\s+(?:PERMISSIVE|RESTRICTIVE)\s*)?$/i;

/** The unguarded `FOR UPDATE` row locks in one file (comments excluded, SQL inside strings kept). */
function rowLocks(x: SourceFile): Hit[] {
  const text = x.noComments;
  const hits: Hit[] = [];
  for (const m of text.matchAll(/\bFOR\s+UPDATE\b/g)) {
    const end = m.index + m[0].length;
    if (LOCK_GUARD.test(text.slice(end, end + 300))) continue;
    const head = text.slice(Math.max(0, m.index - 400), m.index);
    if (POLICY_HEAD.test(head.slice(head.lastIndexOf(';') + 1))) continue;
    hits.push({ file: x.rel, line: lineOf(x, m.index) });
  }
  return hits;
}

export const LAYER4B: readonly Signal[] = [
  def(4, 8, 'single-wire-contract', 'Exactly one wire-contract package', '1',
    'Keep every request/response type in one contract package that both client and server import.', (f) => {
      const dirs = contractDirs(f);
      if (dirs.size === 1) return out(1, `1 contract package (${[...dirs].join('')})`);
      if (dirs.size > 1) return out(0.5, `${dirs.size} contract packages`, [...dirs].toSorted().map((d) => ({ file: d, line: 0 })), dirs.size - 1);
      return f.ui.length > 0 || serverFiles(f).length > 0 ? out(0, 'no contract package', [], 1) : na('no client or server');
    }),
  def(4, 9, 'route-wire-alignment', 'Client calls that hit a declared server route', '100%',
    'Add the route the client calls, or fix the client path; a mismatch is a 404 in production.', (f) => {
      const calls = clientCalls(f);
      const routes = serverRoutes(f).map((r) => r.path);
      const bad = calls.filter((c) => !routes.some((r) => routeMatches(c.path, r)));
      return byRatio(calls.length - bad.length, calls.length, 'client calls wired', bad.map((c) => c.hit));
    }),
  def(4, 10, 'health-sha', '`/health` returns the running commit sha', 'route + sha',
    'Serve GET /health with { ok, sha } so a deploy can prove which build is live.', (f) => {
      const servers = serverFiles(f);
      if (servers.length === 0) return na('no HTTP server');
      const health = f.prod.filter((x) => /['"`]\/(?:health|healthz|v\d+\/health)['"`/]/.test(x.noComments));
      return byParts([health.length > 0, health.some((x) => /\b(?:sha|commit|gitSha|git_sha|revision)\b/i.test(x.code))], '/health checks');
    }),
  def(4, 11, 'systemd-units', 'systemd units: no `OOMPolicy=stop`, StateDirectory= matches /var/lib paths', '100%',
    'Drop OOMPolicy=stop (it kills the whole unit) and declare StateDirectory= for every /var/lib path used.', (f) => {
      const units = f.files.filter((x) => x.ext === 'service' && x.kind !== 'fixture');
      const bad: Hit[] = [];
      for (const u of units) {
        const oom = hitsIn(u, /^\s*OOMPolicy\s*=\s*stop\b/gm, 'text');
        const state = /^\s*StateDirectory\s*=\s*(.+)$/m.exec(u.text)?.[1] ?? '';
        const libs = [...u.text.matchAll(/\/var\/lib\/([\w.-]+)/g)].map((m) => m[1] ?? '');
        const missing = libs.filter((d) => !state.split(/\s+/).some((s) => s.split('/')[0] === d));
        bad.push(...oom, ...(missing.length > 0 ? [firstHit(u, /\/var\/lib\//g, 'text')] : []));
      }
      const badUnits = new Set(bad.map((h) => h.file));
      return byRatio(units.length - badUnits.size, units.length, 'units clean', bad);
    }),
  def(4, 12, 'for-update-safety', '`FOR UPDATE` without SKIP LOCKED/NOWAIT or an advisory lock', '0',
    'Take pg_advisory_xact_lock first, or use FOR UPDATE SKIP LOCKED / NOWAIT so workers cannot deadlock.', (f) => {
      const files = f.prod.filter((x) => /\bFOR\s+UPDATE\b/.test(x.noComments));
      if (files.length === 0 && f.sql.length === 0) return na('no SQL');
      const bad = files.filter((x) => !/pg_(?:try_)?advisory_(?:xact_)?lock/.test(x.noComments)).flatMap(rowLocks);
      return byCount(bad, 3, 'unguarded FOR UPDATE');
    }),
  def(4, 13, 'export-limit-trap', 'Hard-coded LIMIT in export/CSV paths (silent truncation)', '0',
    'Stream the export with keyset pagination; a fixed LIMIT 1000 silently drops row 1001.', (f) => {
      const files = f.prod.filter((x) => /csv|export/i.test(x.base) || /text\/csv/.test(x.noComments));
      if (files.length === 0) return na('no export/CSV code');
      return byCount(scan(files, /\bLIMIT\s+\d{3,}\b|\.limit\s*\(\s*\d{3,}\s*\)/g, 'noComments'), 3, 'hard-coded export limits');
    }),
  def(4, 14, 'route-manifest-fresh', 'Route manifest / OpenAPI matches the code routes', 'Jaccard 100%',
    'Regenerate the route manifest from the code (and fail CI when it drifts).', (f) => {
      const routes = new Set(serverRoutes(f).map((r) => r.path));
      if (routes.size === 0) return na('no server routes');
      const files = manifestFiles(f);
      if (files.length === 0) return out(0, 'no route manifest or OpenAPI file', [], 1);
      const listed = manifestPaths(f, files);
      const inter = [...routes].filter((r) => listed.has(r)).length;
      const union = new Set([...routes, ...listed]).size;
      const missing = [...routes].filter((r) => !listed.has(r)).toSorted();
      return out(union === 0 ? 0 : inter / union, `${inter}/${union} routes agree (${round2((inter * 100) / Math.max(1, union))}%)`, missing.map((r) =>
        ({ file: r, line: 0 })), union - inter);
    }),
  def(4, 15, 'error-envelope', 'One error-envelope shape across responses', '100% one shape',
    'Return every error as the same envelope, e.g. { error: { code, message } }.', (f) => {
      const shapes: { readonly key: string; readonly hit: Hit }[] = [];
      for (const x of serverFiles(f)) {
        for (const m of x.noComments.matchAll(/\b(?:json|send|reply|respond\w*)\s*\(\s*(?:\d{3}\s*,\s*)?\{\s*(error|message|err|errors|detail|reason)\s*:/g)) {
          shapes.push({ key: m[1] ?? '', hit: { file: x.rel, line: lineOf(x, m.index) } });
        }
      }
      if (shapes.length < 3) return na(`only ${shapes.length} error responses`);
      const tally = new Map<string, number>();
      for (const sh of shapes) tally.set(sh.key, (tally.get(sh.key) ?? 0) + 1);
      const [topKey, topN] = [...tally].toSorted((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0] ?? ['', 0];
      const off = shapes.filter((sh) => sh.key !== topKey).map((sh) => sh.hit);
      return out(topN / shapes.length, `${topN}/${shapes.length} errors use { ${topKey} } (${round2((topN * 100) / shapes.length)}%)`, off, off.length);
    }),
];
