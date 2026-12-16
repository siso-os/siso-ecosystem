// systemd-deploy-contract-gate: unit files must keep the deploy contract the runtime relies on.
//   oom-stop-on-live     OOMPolicy=stop on a unit in a live/show slice: one OOM kill stops every process in a show
//   state-dir-mismatch   ReadWritePaths=/var/lib/<x> without StateDirectory=<x> (dir missing or wrong owner at boot)
//   state-path-unwritable ProtectSystem=strict and a /var/lib/<x> path used with neither StateDirectory nor ReadWritePaths
//   exec-start-missing / exec-start-relative / exec-target-missing  ExecStart absent, not absolute, or pointing at a
//                        release path (mapped by execRoots) whose file is not in the repo
//   health-without-sha   a health handler that does not expose a sha/commit field (no way to prove what is running)
import { listFiles, finding, lineOf, readTree, report } from './shared.ts';
import type { Finding, GateReport, Tree } from './shared.ts';
import { extractStrings } from './ts-strings.ts';

const GATE = 'systemd-deploy-contract';

export interface SystemdOptions {
  /** Case-insensitive markers; a unit whose name or Slice= contains one is a live unit. */
  readonly liveMarkers: readonly string[];
  /** Deployed path prefix -> repo-relative folder, e.g. { '/opt/app/current/': '' }. */
  readonly execRoots: Readonly<Record<string, string>>;
  /** Route strings that mark a health handler. */
  readonly healthPaths: readonly string[];
}

export const DEFAULT_SYSTEMD_OPTIONS: SystemdOptions = {
  liveMarkers: ['live', 'show'],
  execRoots: {},
  healthPaths: ['/health', '/healthz', '/readyz', '/_health', '/healthcheck'],
};

export type Unit = ReadonlyMap<string, readonly string[]>;

/** Parses a unit file into `Section.Key -> values` (repeat keys append; `Key=` resets). */
export function parseUnit(text: string): Unit {
  const out = new Map<string, string[]>();
  let section = '';
  const joined = text.replace(/\\\r?\n/g, ' ');
  for (const raw of joined.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec !== null) {
      section = sec[1] ?? '';
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = `${section}.${line.slice(0, eq).trim()}`;
    const value = line.slice(eq + 1).trim();
    if (value === '') out.set(key, []);
    else out.set(key, [...(out.get(key) ?? []), value]);
  }
  return out;
}

function values(unit: Unit, key: string): string[] {
  return (unit.get(key) ?? []).flatMap((v) => v.split(/\s+/)).filter((v) => v !== '');
}

function first(unit: Unit, key: string): string | undefined {
  const v = unit.get(key);
  return v === undefined ? undefined : v[v.length - 1];
}

const VAR_LIB = /\/var\/lib\/([\w.@-]+)/g;

function checkUnit(path: string, unit: Unit, existing: ReadonlySet<string>, o: SystemdOptions): Finding[] {
  const out: Finding[] = [];
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const slice = (first(unit, 'Service.Slice') ?? '').toLowerCase();
  const live = o.liveMarkers.some((m) => name.includes(m.toLowerCase()) || slice.includes(m.toLowerCase()));
  if (live && first(unit, 'Service.OOMPolicy') === 'stop') {
    out.push(finding(GATE, 'oom-stop-on-live', 'hard', path, 'OOMPolicy=stop on a live unit; use OOMPolicy=continue (one OOM kill must not stop the show)'));
  }
  const stateDirs = new Set(values(unit, 'Service.StateDirectory').map((d) => (d.split(':')[0] ?? '').split('/')[0] ?? ''));
  const rw = values(unit, 'Service.ReadWritePaths').map((p) => p.replace(/^-/, ''));
  for (const p of rw) {
    for (const m of p.matchAll(VAR_LIB)) {
      const dir = m[1] ?? '';
      if (!stateDirs.has(dir)) {
        const declared = [...stateDirs].join(', ') || 'none';
        out.push(finding(GATE, 'state-dir-mismatch', 'hard', path, `ReadWritePaths=${p} but StateDirectory= does not declare ${dir} (declared: ${declared})`));
      }
    }
  }
  if (first(unit, 'Service.ProtectSystem') === 'strict') {
    const used = [...(unit.get('Service.Environment') ?? []), ...(unit.get('Service.ExecStart') ?? [])].join(' ');
    for (const m of used.matchAll(VAR_LIB)) {
      const dir = m[1] ?? '';
      if (!stateDirs.has(dir) && !rw.some((p) => p.startsWith(`/var/lib/${dir}`))) {
        out.push(finding(GATE, 'state-path-unwritable', 'hard', path,
          `/var/lib/${dir} is used under ProtectSystem=strict without StateDirectory= or ReadWritePaths=`));
      }
    }
  }
  if (!path.endsWith('.service')) return out;
  const execs = unit.get('Service.ExecStart') ?? [];
  if (execs.length === 0 && first(unit, 'Service.Type') !== 'oneshot') {
    out.push(finding(GATE, 'exec-start-missing', 'hard', path, 'service has no ExecStart='));
  }
  for (const exec of execs) {
    const tokens = exec.split(/\s+/);
    const program = (tokens[0] ?? '').replace(/^[@\-:+!]+/, '');
    if (!program.startsWith('/') && !program.startsWith('%')) {
      out.push(finding(GATE, 'exec-start-relative', 'soft', path, `ExecStart program "${program}" is not an absolute path`));
    }
    for (const token of [program, ...tokens.slice(1)]) {
      for (const [prefix, repoDir] of Object.entries(o.execRoots)) {
        if (!token.startsWith(prefix)) continue;
        const rel = `${repoDir}${token.slice(prefix.length)}`.replace(/^\/+/, '');
        if (!existing.has(rel)) {
          out.push(finding(GATE, 'exec-target-missing', 'hard', path, `ExecStart target ${token} maps to ${rel}, which is not in the repo`));
        }
      }
    }
  }
  return out;
}

/** The route string is registered: app.get('/healthz', ...), route('/healthz'), pathname === '/healthz', case '/healthz':,
 * or `path: '/healthz'` inside a route-table entry that also names a method. */
const CALL_BEFORE = /(?:(?:\.(?:get|all|head|route|on)|\broute)\s*\(\s*(?:['"`]\w+['"`]\s*,\s*)?|\b(?:pathname|path|url)\s*===?\s*|\bcase\s+)$/;
const TABLE_BEFORE = /\bmethod\s*:[^{}]*\b(?:path|route|pattern)\s*:\s*$/;
const SHA_FIELD = /\b(?:sha|commit|gitSha|git_sha|commitSha|buildSha|revision)\b/;
const isTest = (p: string): boolean => /\.(?:test|spec)\.[cm]?tsx?$/.test(p);

function isHandler(src: string, offset: number): boolean {
  const before = src.slice(Math.max(0, offset - 120), offset);
  return CALL_BEFORE.test(before.slice(-40)) || TABLE_BEFORE.test(before);
}

/** Text that answers the health request: the inline window, or the body of a handler passed by name. */
function handlerText(src: string, end: number): string {
  const named = /^\s*,\s*([A-Za-z_$][\w$]*)\s*\)/.exec(src.slice(end, end + 80));
  const name = named?.[1];
  if (name !== undefined) {
    const forms = [`function ${name}(`, `function ${name} (`, `const ${name} =`, `let ${name} =`];
    const def = Math.max(...forms.map((f) => src.indexOf(f)));
    if (def >= 0) return src.slice(def, def + 1500);
  }
  return src.slice(end, end + 1500);
}

function checkHealth(files: Tree, o: SystemdOptions): { readonly findings: Finding[]; readonly handlers: number } {
  const out: Finding[] = [];
  let handlers = 0;
  for (const [path, src] of files) {
    if (!/\.[cm]?tsx?$/.test(path) || isTest(path)) continue;
    for (const lit of extractStrings(src)) {
      if (!o.healthPaths.includes(lit.text) || !isHandler(src, lit.offset)) continue;
      const end = lit.offset + lit.text.length + 2;
      const near = extractStrings(src.slice(end, end + 120)).map((l) => l.text);
      if (near.some((t) => o.healthPaths.includes(t))) continue;
      handlers += 1;
      if (!SHA_FIELD.test(handlerText(src, end))) {
        const at = `${path}:${lineOf(src, lit.offset)}`;
        out.push(finding(GATE, 'health-without-sha', 'hard', at, `health handler ${lit.text} does not expose a sha/commit field`));
      }
    }
  }
  return { findings: out, handlers };
}

export function checkSystemdContract(files: Tree, existing: ReadonlySet<string>, options: SystemdOptions = DEFAULT_SYSTEMD_OPTIONS): GateReport {
  const units = [...files.keys()].filter((p) => /\.(?:service|slice|socket|timer)$/.test(p)).toSorted();
  const findings: Finding[] = [];
  for (const path of units) findings.push(...checkUnit(path, parseUnit(files.get(path) ?? ''), existing, options));
  let handlers = 0;
  if (units.length > 0) {
    const health = checkHealth(files, options);
    handlers = health.handlers;
    findings.push(...health.findings);
    if (handlers === 0) findings.push(finding(GATE, 'no-health-handler', 'soft', '.', 'units ship but no health handler route was found'));
  }
  return report(GATE, findings, { units: units.length, healthHandlers: handlers });
}

export function checkSystemdContractAt(root: string, options: SystemdOptions = DEFAULT_SYSTEMD_OPTIONS): GateReport {
  const files = readTree(root, ['.service', '.slice', '.socket', '.timer', '.ts', '.tsx', '.mts', '.cts']);
  return checkSystemdContract(files, new Set(listFiles(root, [''])), options);
}
