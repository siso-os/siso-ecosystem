// toolchain: declarative catalog and doctor for external OSS CLI binaries Bedrock invokes across a PROCESS boundary.
// Keeps Bedrock's MIT core at `dependencies: {}` while giving every stamped repo first-class access to maintained OSS tools.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseJson } from '../contract/contract.api.ts';
import { findSqlTool, type SqlToolInstaller } from '../db/index.ts';

export type ToolchainTrack = 'ui' | 'api' | 'sql' | 'ci' | 'merge' | 'lint' | 'context';
export type LicenseFence = 'DIRECT' | 'PROCESS';

export interface ToolSpec {
  readonly id: string;
  readonly bin: string;
  readonly repo: string;
  readonly license: string;
  readonly fence: LicenseFence;
  readonly devOnly: boolean;
  readonly tracks: readonly ToolchainTrack[];
  readonly versionArgs: readonly string[];
  readonly versionPattern: RegExp;
  readonly minVersion?: string | undefined;
  readonly cliShape?: readonly string[] | undefined;
  readonly install: Readonly<Partial<Record<'darwin' | 'linux', string>>>;
}

export interface ProbeResult {
  readonly code: number | null;
  readonly output: string;
}
export type ToolProbeFn = (bin: string, args: readonly string[]) => ProbeResult | null;

export interface ToolStatus {
  readonly id: string;
  readonly bin: string;
  readonly tracks: readonly ToolchainTrack[];
  readonly fence: LicenseFence;
  readonly devOnly: boolean;
  readonly found: boolean;
  readonly version: string | null;
  readonly ok: boolean;
  readonly reason: string | null;
  readonly install: string | null;
}

interface RawToolSpec extends Omit<ToolSpec, 'versionPattern'> {
  readonly versionPattern: string;
}

const SEMVER_RE = /(\d+\.\d+\.\d+)/;
function loadCatalog(): readonly ToolSpec[] {
  const raw = parseJson(readFileSync(new URL('./toolchain.json', import.meta.url), 'utf8'));
  if (!Array.isArray(raw)) return [];
  const out: ToolSpec[] = [];
  for (const item of raw as readonly RawToolSpec[]) {
    out.push({
      id: item.id, bin: item.bin, repo: item.repo, license: item.license, fence: item.fence, devOnly: item.devOnly,
      tracks: item.tracks, versionArgs: item.versionArgs, versionPattern: SEMVER_RE,
      minVersion: item.minVersion, cliShape: item.cliShape, install: item.install,
    });
  }
  return out;
}
export const TOOLCHAIN: readonly ToolSpec[] = loadCatalog();

const isMissing = (e: unknown): boolean => typeof e === 'object' && e !== null && 'code' in e && e.code === 'ENOENT';

function semverGte(actual: string, min: string): boolean {
  const a = actual.split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv;
  }
  return true;
}

const isSqlTool = (bin: string): bin is 'pgfence' | 'squawk' => bin === 'pgfence' || bin === 'squawk';
export const defaultProbe: ToolProbeFn = (bin, args) => {
  // The SQL pair may live in the cache the gate installs into, where PATH does not look. A probe only looks: it installs nothing.
  const at = isSqlTool(bin) ? findSqlTool(bin, { ...process.env, SISO_SQL_TOOLS: 'off' }).path : null;
  const r = spawnSync(at ?? bin, [...args], { encoding: 'utf8', timeout: 10_000 });
  if (isMissing(r.error)) return null;
  return { code: args[0] === '--help' ? r.status : r.status ?? 1, output: `${r.stdout ?? ''}${r.stderr ?? ''}` };
};

export function installHint(spec: ToolSpec, platform: string = process.platform): string | null {
  const key = platform === 'darwin' ? 'darwin' : 'linux';
  return spec.install[key] ?? spec.install.linux ?? spec.install.darwin ?? null;
}

function mkStatus(spec: ToolSpec, install: string | null, found: boolean, version: string | null, ok: boolean, reason: string | null): ToolStatus {
  return { id: spec.id, bin: spec.bin, tracks: spec.tracks, fence: spec.fence, devOnly: spec.devOnly, found, version, ok, reason, install };
}

function probeOne(spec: ToolSpec, probe: ToolProbeFn, platform: string): ToolStatus {
  const hint = installHint(spec, platform);
  const res = probe(spec.bin, spec.versionArgs);
  if (res === null) {
    return mkStatus(spec, hint, false, null, false, `missing binary "${spec.bin}"${hint ? ` (install: ${hint})` : ''}`);
  }
  const version = spec.versionPattern.exec(res.output)?.[1] ?? null;
  if (res.code !== 0 || version === null) {
    return mkStatus(spec, hint, true, version, false, `"${spec.bin}" version check failed (exit ${String(res.code)})`);
  }
  if (spec.minVersion !== undefined && !semverGte(version, spec.minVersion)) {
    return mkStatus(spec, hint, true, version, false, `${spec.id} ${version} < min ${spec.minVersion}${hint ? ` (upgrade: ${hint})` : ''}`);
  }
  if (spec.cliShape !== undefined && spec.cliShape.length > 0) {
    const help = probe(spec.bin, ['--help']);
    if (help?.code !== 0) {
      return mkStatus(spec, hint, true, version, false, `"${spec.bin}" --help failed (exit ${String(help?.code ?? null)})`);
    }
    const missingSub = spec.cliShape.filter((sub) => !new RegExp(`\\b${sub}\\b`).test(help.output));
    if (missingSub.length > 0) {
      return mkStatus(spec, hint, true, version, false, `${spec.id} ${version} CLI drift: missing subcommand(s) ${missingSub.join(', ')}`);
    }
  }
  return mkStatus(spec, hint, true, version, true, null);
}

export function probeToolchain(tracks?: readonly ToolchainTrack[], probe: ToolProbeFn = defaultProbe, platform: string = process.platform): ToolStatus[] {
  const wanted = tracks !== undefined && tracks.length > 0 ? new Set(tracks) : null;
  const specs = wanted ? TOOLCHAIN.filter((s) => s.tracks.some((t) => wanted.has(t))) : TOOLCHAIN;
  return specs.map((spec) => probeOne(spec, probe, platform));
}

function formatLine(p: ToolStatus): string {
  if (p.ok) return `  OK   ${p.id.padEnd(14)} ${String(p.version).padEnd(10)} [${p.tracks.join(',')}]${p.devOnly ? ' (DEV-only)' : ''}`;
  return `  MISS ${p.id.padEnd(14)} [${p.tracks.join(',')}] ${p.reason ?? 'unavailable'}`;
}

export interface ToolchainSummary {
  readonly ok: boolean;
  readonly present: number;
  readonly missing: readonly string[];
  readonly text: string;
}

export function toolchainReport(probes: readonly ToolStatus[]): ToolchainSummary {
  const missing = probes.filter((p) => !p.ok).map((p) => p.id);
  const present = probes.filter((p) => p.ok).length;
  const header = `toolchain: ${present}/${probes.length} ready${missing.length ? ` (missing: ${missing.join(', ')})` : ''}`;
  return { ok: missing.length === 0, present, missing, text: `${header}\n${probes.map(formatLine).join('\n')}\n` };
}

export function requireTools(track: ToolchainTrack, probe: ToolProbeFn = defaultProbe, platform: string = process.platform): string[] {
  return probeToolchain([track], probe, platform).filter((p) => !p.ok).map((p) => `${p.id}: ${p.reason ?? 'unavailable'}`);
}

const VALID_TRACKS = new Set<string>(['ui', 'api', 'sql', 'ci', 'merge', 'lint', 'context']);

/** `siso-kit.ts tools install`: the SQL gate's two linters, now, instead of when it first needs them. Exit 0 both there, 2 not. */
export function installMain(out: (s: string) => void, env: NodeJS.ProcessEnv = process.env, install?: SqlToolInstaller): number {
  const got = (['pgfence', 'squawk'] as const).map((name) => ({ name, ...findSqlTool(name, env, install) }));
  for (const t of got) out(t.path === null ? `MISSING ${t.name}: ${t.why}\n` : `OK ${t.name} (${t.from}): ${t.path}\n`);
  return got.every((t) => t.path !== null) ? 0 : 2;
}

export function main(argv: readonly string[], out: (s: string) => void = (s) => void process.stdout.write(s), probe: ToolProbeFn = defaultProbe): number {
  if (argv[0] === 'install') return installMain(out);
  const json = argv.includes('--json');
  const strict = argv.includes('--strict');
  const trackArg = argv.find((a) => a.startsWith('--track='))?.slice(8);
  const tracks = trackArg ? trackArg.split(',').map((t) => t.trim()).filter((t): t is ToolchainTrack => VALID_TRACKS.has(t)) : undefined;
  const probes = probeToolchain(tracks, probe);
  const rep = toolchainReport(probes);
  out(json ? `${JSON.stringify({ ok: rep.ok, present: rep.present, total: probes.length, missing: rep.missing, tools: probes }, null, 2)}\n` : rep.text);
  return strict && !rep.ok ? 2 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
