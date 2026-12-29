#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// CLI for Supply-Chain & Release Lifecycle Gate (`siso-kit lifecycle`, OS #8):
// audits feature flags & kill-switches, fork upkeep & license/patch hygiene, and runtime EOL schedules.
// Exit codes: 0 = ALLOW, 1 = BLOCK, 2 = invalid input / usage error.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { writeFileWhole } from '../../contract/contract.api.ts';
import {
  auditReleaseLifecycle,
  extractFlagReferencesFromSource,
  parseForkManifest,
  type EolCalendarEntry,
  type FeatureFlagReference,
  type FeatureFlagSpec,
  type FeatureFlagsInput,
  type ForkUpkeepInput,
  type ReleaseLifecycleInput,
  type ReleaseLifecycleReport,
  type RepoConfigFile,
  type RuntimeEolInput,
  type RuntimeObservation,
} from '../release-lifecycle.ts';

const USAGE = [
  'Usage: siso-lifecycle-gate [options]',
  '',
  'Options:',
  '  --repo <dir>                 Repo directory to scan for runtime config files',
  '  --flags <path>               JSON file with feature flags registry (and optional codeReferences)',
  '  --scan-code <dir>            Optional source directory to scan for feature flag references',
  '  --forks <path>               JSON file with fork manifest (fork.json / SOURCES.json style)',
  '  --eol <path>                 JSON file with extra EOL observations, customCalendar, or migrationTickets',
  '  --now <iso>                  Reference ISO-8601 date/timestamp (default: current UTC date)',
  '  --max-age-days <n>           Max non-kill-switch feature flag age in days (default: 90)',
  '  --max-commits-behind <n>     Max commits behind upstream for forks (default: 50)',
  '  --max-days-stale <n>         Max days since upstream sync for forks (default: 90)',
  '  --warn-days <n>              Days before EOL requiring a migration ticket (default: 90)',
  '  --strict-unknown             Fail closed on runtimes absent from the EOL calendar',
  '  --json                       Emit siso.release-lifecycle/1 JSON to stdout',
  '  --out <path>                 Write JSON report atomically to a file',
  '  -h, --help                   Show this help text',
  '',
  'Exit codes: 0 = ALLOW, 1 = BLOCK, 2 = invalid input / usage error',
].join('\n');

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.out', 'dist', 'build', 'coverage', '.siso', 'scratch']);
const ROOT_CONFIG_FILES = [
  'package.json',
  '.nvmrc',
  '.node-version',
  'pyproject.toml',
  '.python-version',
  'Dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
];

class LifecycleInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LifecycleInputError';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseNonNegNumberFlag(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new LifecycleInputError(`--${name} requires a non-negative number`);
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new LifecycleInputError(`--${name} must be a non-negative number (got "${raw}")`);
  }
  return parsed;
}

function readJsonChecked(filePath: string, label: string): unknown {
  const full = resolve(filePath);
  if (!existsSync(full)) {
    throw new LifecycleInputError(`${label} file not found: ${filePath}`);
  }
  try {
    return JSON.parse(readFileSync(full, 'utf8'));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new LifecycleInputError(`${label} is not valid JSON (${filePath}): ${msg}`);
  }
}

function collectRepoConfigFiles(repoDir: string): readonly RepoConfigFile[] {
  const root = resolve(repoDir);
  if (!existsSync(root)) {
    throw new LifecycleInputError(`--repo directory not found: ${repoDir}`);
  }
  const files: RepoConfigFile[] = [];
  for (const rel of ROOT_CONFIG_FILES) {
    const full = join(root, rel);
    if (existsSync(full)) {
      files.push({ path: rel, content: readFileSync(full, 'utf8') });
    }
  }
  const workflowsDir = join(root, '.github', 'workflows');
  if (existsSync(workflowsDir)) {
    const entries = readdirSync(workflowsDir, { withFileTypes: true }).toSorted((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) {
        const rel = `.github/workflows/${entry.name}`;
        files.push({ path: rel, content: readFileSync(join(workflowsDir, entry.name), 'utf8') });
      }
    }
  }
  return files;
}

function collectSourceFiles(dir: string, root: string, out: RepoConfigFile[]): void {
  const entries = readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, root, out);
    } else if (entry.isFile() && /\.(?:ts|tsx|mts|js|jsx|mjs|py)$/i.test(entry.name)) {
      out.push({ path: relative(root, full).replaceAll('\\', '/'), content: readFileSync(full, 'utf8') });
    }
  }
}

function parseFlagsConfig(
  raw: unknown,
  scanCodeDir: string | undefined,
  maxAgeDays: number | undefined,
): Omit<FeatureFlagsInput, 'nowIso'> {
  let flags: FeatureFlagSpec[];
  let codeReferences: FeatureFlagReference[] = [];
  let fileMaxAgeDays: number | undefined;
  let highRiskDomains: readonly string[] | undefined;

  if (Array.isArray(raw)) {
    flags = raw as FeatureFlagSpec[];
  } else if (isPlainRecord(raw) && Array.isArray(raw['flags'])) {
    flags = raw['flags'] as FeatureFlagSpec[];
    if (Array.isArray(raw['codeReferences'])) {
      codeReferences = [...(raw['codeReferences'] as FeatureFlagReference[])];
    }
    if (typeof raw['maxAgeDays'] === 'number') fileMaxAgeDays = raw['maxAgeDays'];
    if (Array.isArray(raw['highRiskDomains'])) {
      highRiskDomains = raw['highRiskDomains'].filter((d): d is string => typeof d === 'string');
    }
  } else {
    throw new LifecycleInputError('--flags JSON must be an array or an object with a "flags" array');
  }

  if (scanCodeDir !== undefined) {
    const abs = resolve(scanCodeDir);
    if (!existsSync(abs)) {
      throw new LifecycleInputError(`--scan-code directory not found: ${scanCodeDir}`);
    }
    const sourceFiles: RepoConfigFile[] = [];
    collectSourceFiles(abs, abs, sourceFiles);
    codeReferences = [...codeReferences, ...extractFlagReferencesFromSource(sourceFiles)];
  }

  const effectiveMaxAge = maxAgeDays ?? fileMaxAgeDays;
  return {
    flags,
    ...(codeReferences.length > 0 ? { codeReferences } : {}),
    ...(effectiveMaxAge !== undefined ? { maxAgeDays: effectiveMaxAge } : {}),
    ...(highRiskDomains !== undefined ? { highRiskDomains } : {}),
  };
}

function parseEolConfig(raw: unknown): {
  readonly observations?: readonly RuntimeObservation[];
  readonly customCalendar?: readonly EolCalendarEntry[];
  readonly migrationTickets?: Readonly<Record<string, string>>;
  readonly warnDays?: number;
} {
  if (!isPlainRecord(raw)) {
    throw new LifecycleInputError('--eol JSON must be an object');
  }
  const observations = Array.isArray(raw['observations']) ? (raw['observations'] as RuntimeObservation[]) : undefined;
  const customCalendar = Array.isArray(raw['customCalendar'])
    ? (raw['customCalendar'] as EolCalendarEntry[])
    : undefined;
  const migrationTickets = isPlainRecord(raw['migrationTickets'])
    ? (Object.fromEntries(
        Object.entries(raw['migrationTickets']).filter((e): e is [string, string] => typeof e[1] === 'string'),
      ) as Record<string, string>)
    : undefined;
  const warnDays = typeof raw['warnDays'] === 'number' ? raw['warnDays'] : undefined;
  return {
    ...(observations !== undefined ? { observations } : {}),
    ...(customCalendar !== undefined ? { customCalendar } : {}),
    ...(migrationTickets !== undefined ? { migrationTickets } : {}),
    ...(warnDays !== undefined ? { warnDays } : {}),
  };
}

function formatHumanReport(report: ReleaseLifecycleReport): string {
  const lines: string[] = [
    `LIFECYCLE GATE: ${report.verdict}`,
    `  nowIso:   ${report.nowIso}`,
    `  summary:  errors=${String(report.summary.errors)} warnings=${String(report.summary.warnings)} ` +
      `flags=${String(report.summary.featureFlagsChecked)} forks=${String(report.summary.forksChecked)} ` +
      `runtimes=${String(report.summary.runtimesChecked)}`,
  ];
  for (const f of report.findings) {
    lines.push(`  [ERROR] [${f.domain}] ${f.code} (${f.subject}): ${f.message}`);
  }
  for (const w of report.warnings) {
    lines.push(`  [WARN]  [${w.domain}] ${w.code} (${w.subject}): ${w.message}`);
  }
  return lines.join('\n');
}

export function runCli(argv: readonly string[]): number {
  let values: {
    repo?: string;
    flags?: string;
    'scan-code'?: string;
    forks?: string;
    eol?: string;
    now?: string;
    'max-age-days'?: string;
    'max-commits-behind'?: string;
    'max-days-stale'?: string;
    'warn-days'?: string;
    'strict-unknown'?: boolean;
    json?: boolean;
    out?: string;
    help?: boolean;
  };
  let positionals: string[];

  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: false,
      strict: true,
      options: {
        repo: { type: 'string' },
        flags: { type: 'string' },
        'scan-code': { type: 'string' },
        forks: { type: 'string' },
        eol: { type: 'string' },
        now: { type: 'string' },
        'max-age-days': { type: 'string' },
        'max-commits-behind': { type: 'string' },
        'max-days-stale': { type: 'string' },
        'warn-days': { type: 'string' },
        'strict-unknown': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        out: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`siso-lifecycle-gate: invalid arguments: ${msg}\n${USAGE}\n`);
    return 2;
  }

  if (values.help === true) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  if (positionals.length > 0) {
    process.stderr.write(`siso-lifecycle-gate: unexpected positional arguments\n${USAGE}\n`);
    return 2;
  }

  const hasAnyTarget =
    (values.repo?.trim().length ?? 0) > 0 ||
    (values.flags?.trim().length ?? 0) > 0 ||
    (values.forks?.trim().length ?? 0) > 0 ||
    (values.eol?.trim().length ?? 0) > 0;

  if (!hasAnyTarget) {
    process.stderr.write('siso-lifecycle-gate: provide at least one of --repo, --flags, --forks, or --eol\n');
    return 2;
  }

  try {
    const nowIso = values.now?.trim() ?? new Date().toISOString().slice(0, 10);
    if (nowIso.length === 0) {
      throw new LifecycleInputError('--now must not be empty');
    }
    const maxAgeDays = parseNonNegNumberFlag(values['max-age-days'], 'max-age-days');
    const maxCommitsBehind = parseNonNegNumberFlag(values['max-commits-behind'], 'max-commits-behind');
    const maxDaysStale = parseNonNegNumberFlag(values['max-days-stale'], 'max-days-stale');
    const warnDays = parseNonNegNumberFlag(values['warn-days'], 'warn-days');

    let featureFlags: Omit<FeatureFlagsInput, 'nowIso'> | undefined;
    if (values.flags !== undefined && values.flags.trim().length > 0) {
      const rawFlags = readJsonChecked(values.flags.trim(), '--flags');
      const scanDir = values['scan-code']?.trim() || undefined;
      featureFlags = parseFlagsConfig(rawFlags, scanDir, maxAgeDays);
    }

    let forkUpkeep: Omit<ForkUpkeepInput, 'nowIso'> | undefined;
    if (values.forks !== undefined && values.forks.trim().length > 0) {
      const full = resolve(values.forks.trim());
      if (!existsSync(full)) {
        throw new LifecycleInputError(`--forks file not found: ${values.forks.trim()}`);
      }
      try {
        const forks = parseForkManifest(readFileSync(full, 'utf8'));
        forkUpkeep = {
          forks,
          ...(maxCommitsBehind !== undefined ? { maxCommitsBehind } : {}),
          ...(maxDaysStale !== undefined ? { maxDaysStale } : {}),
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new LifecycleInputError(`--forks manifest invalid: ${msg}`);
      }
    }

    let runtimeEol: Omit<RuntimeEolInput, 'nowIso'> | undefined;
    const repoFiles =
      values.repo !== undefined && values.repo.trim().length > 0
        ? collectRepoConfigFiles(values.repo.trim())
        : undefined;
    const eolFile =
      values.eol !== undefined && values.eol.trim().length > 0
        ? parseEolConfig(readJsonChecked(values.eol.trim(), '--eol'))
        : undefined;

    if (repoFiles !== undefined || eolFile !== undefined) {
      const effectiveWarnDays = warnDays ?? eolFile?.warnDays;
      runtimeEol = {
        ...(repoFiles !== undefined ? { files: repoFiles } : {}),
        ...(eolFile?.observations !== undefined ? { observations: eolFile.observations } : {}),
        ...(eolFile?.customCalendar !== undefined ? { customCalendar: eolFile.customCalendar } : {}),
        ...(eolFile?.migrationTickets !== undefined ? { migrationTickets: eolFile.migrationTickets } : {}),
        ...(effectiveWarnDays !== undefined ? { warnDays: effectiveWarnDays } : {}),
        ...(values['strict-unknown'] === true ? { strictUnknown: true } : {}),
      };
    }

    const input: ReleaseLifecycleInput = {
      nowIso,
      ...(featureFlags !== undefined ? { featureFlags } : {}),
      ...(forkUpkeep !== undefined ? { forkUpkeep } : {}),
      ...(runtimeEol !== undefined ? { runtimeEol } : {}),
    };

    const report = auditReleaseLifecycle(input);
    const hasClockError = report.findings.some(
      (f) => f.code === 'FLAG_INVALID_CLOCK' || f.code === 'FORK_INVALID_CLOCK' || f.code === 'EOL_INVALID_CLOCK',
    );
    if (hasClockError) {
      process.stderr.write(`siso-lifecycle-gate: invalid --now "${nowIso}"\n`);
      return 2;
    }

    if (values.out !== undefined && values.out.trim().length > 0) {
      writeFileWhole(values.out.trim(), `${JSON.stringify(report, null, 2)}\n`);
    }

    if (values.json === true) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatHumanReport(report)}\n`);
    }

    return report.ok ? 0 : 1;
  } catch (error) {
    if (error instanceof LifecycleInputError) {
      process.stderr.write(`siso-lifecycle-gate: invalid input: ${error.message}\n`);
      return 2;
    }
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`siso-lifecycle-gate: fatal error: ${msg}\n`);
    return 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && existsSync(entry) && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`siso-lifecycle-gate: unhandled error: ${msg}\n`);
    process.exitCode = 1;
  }
}
