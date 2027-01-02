// Portable macOS/Linux host-reliability scar vaccines distilled from real unified-memory host outages.
// Every vaccine carries a mandatory brokenFixture + fixedFixture verified by runVaccineSuite().
import type { ScarVaccine } from './vaccine.ts';

export interface WorkspaceCleanupSample {
  readonly hasBrowserLocalState: boolean;
  readonly hasBrowserDefaultDir: boolean;
  readonly hasSecretFile: boolean;
  readonly allowedCleanup: boolean;
}

export interface DaemonWatchdogSample {
  readonly failedPeriodicJobs: readonly string[];
  readonly maxHeartbeatAgeSec: number;
  readonly hasDockerSockErrors: boolean;
}

export interface LandGateSample {
  readonly checksExitCode: number;
  readonly pushExitCode: number;
  readonly allowedMergeOrSkip: boolean;
}

export interface HostScarState {
  readonly platform: 'darwin' | 'linux';
  readonly testPgNoLogMarker: boolean;
  readonly hostRamGiB: number;
  readonly staticVmRamGiB: number;
  readonly fseventsdRssGiB: number;
  readonly swapPageoutsPerMin: number;
  readonly logRotationScript: string;
  readonly serviceRunnerScript: string;
  readonly nativeDaemonScript: string;
  readonly workspaceCleanup: WorkspaceCleanupSample;
  readonly daemonWatchdog: DaemonWatchdogSample;
  readonly landGate: LandGateSample;
}

export const DEFAULT_HEALTHY_HOST_STATE: HostScarState = {
  platform: 'darwin',
  testPgNoLogMarker: true,
  hostRamGiB: 24,
  staticVmRamGiB: 0,
  fseventsdRssGiB: 0.2,
  swapPageoutsPerMin: 0,
  logRotationScript: 'mv daemon.log daemon.log.1 && kill -USR1 "$pid"',
  serviceRunnerScript: 'exec env-exec --env-file app.env -- node dist/server.js',
  nativeDaemonScript: '. "$(dirname "$0")/box.sh"\nif box_native; then box_api "$api" app.ts; else docker exec "$api" node app.ts; fi',
  workspaceCleanup: {
    hasBrowserLocalState: true,
    hasBrowserDefaultDir: true,
    hasSecretFile: false,
    allowedCleanup: true,
  },
  daemonWatchdog: {
    failedPeriodicJobs: [],
    maxHeartbeatAgeSec: 12,
    hasDockerSockErrors: false,
  },
  landGate: {
    checksExitCode: 0,
    pushExitCode: 0,
    allowedMergeOrSkip: false,
  },
};

const UNSAFE_TRUNC_RE = /(?:^|[;&|]\s*)(?:(?::\s*)?>>?\s*\S+\.log\b|truncate\s+-s\s*0\b)/m;
const UNSAFE_ENV_SOURCE_RE = /(?:^|[;&|]\s*)(?:source|\.)\s+["']?\S*\.env\b/m;
const UNGUARDED_DOCKER_RE = /\b(?:docker\s+(?:exec|ps|compose)|limactl)\b|lima\/[^/\s]+\/sock\/docker\.sock/;
const NATIVE_GUARD_RE = /\b(?:box_native|env-exec|psql-native)\b/;

export const HOST_SCAR_VACCINES: readonly ScarVaccine<HostScarState>[] = [
  {
    id: 'VAC-HOST-FSEVENTS-NOLOG',
    scarOrigin: 'SCAR-027',
    invariant: 'macOS disposable Postgres data sits under a .fseventsd/no_log volume (e.g. APFS sparseimage)',
    brokenFixture: { ...DEFAULT_HEALTHY_HOST_STATE, platform: 'darwin', testPgNoLogMarker: false },
    fixedFixture: DEFAULT_HEALTHY_HOST_STATE,
    check: (s) => (s.platform === 'darwin' && !s.testPgNoLogMarker
      ? { ok: false, detail: 'darwin test Postgres missing .fseventsd/no_log volume guard' }
      : { ok: true }),
  },
  {
    id: 'VAC-HOST-UNIFIED-MEM-BUDGET',
    scarOrigin: 'SCAR-028',
    invariant: 'no static VM >=40% of <=32 GiB host RAM, fseventsd RSS <2 GiB, swap pageouts <10k/min',
    brokenFixture: { ...DEFAULT_HEALTHY_HOST_STATE, hostRamGiB: 24, staticVmRamGiB: 12, fseventsdRssGiB: 6.5 },
    fixedFixture: DEFAULT_HEALTHY_HOST_STATE,
    check: (s) => {
      if (s.hostRamGiB <= 32 && s.staticVmRamGiB > 0 && s.staticVmRamGiB / s.hostRamGiB >= 0.4) {
        return { ok: false, detail: `static VM (${s.staticVmRamGiB} GiB) pins >=40% of ${s.hostRamGiB} GiB host` };
      }
      if (s.fseventsdRssGiB >= 2) return { ok: false, detail: `fseventsd RSS bloat (${s.fseventsdRssGiB} GiB)` };
      if (s.swapPageoutsPerMin >= 10_000) return { ok: false, detail: `swap thrash (${s.swapPageoutsPerMin}/min)` };
      return { ok: true };
    },
  },
  {
    id: 'VAC-HOST-SPARSE-LOG-TRUNC',
    scarOrigin: 'SCAR-029',
    invariant: 'log rotation never truncates open non-O_APPEND daemon logs in place',
    brokenFixture: { ...DEFAULT_HEALTHY_HOST_STATE, logRotationScript: 'truncate -s 0 ha.stderr.log' },
    fixedFixture: DEFAULT_HEALTHY_HOST_STATE,
    check: (s) => (UNSAFE_TRUNC_RE.test(s.logRotationScript)
      ? { ok: false, detail: 'in-place log truncation creates multi-GB sparse null holes on open FDs' }
      : { ok: true }),
  },
  {
    id: 'VAC-HOST-SAFE-ENV-LOADER',
    scarOrigin: 'SCAR-030',
    invariant: 'service runners parse Docker-style .env files safely instead of shell-sourcing them',
    brokenFixture: { ...DEFAULT_HEALTHY_HOST_STATE, serviceRunnerScript: 'set -a; source ./prod.env; set +a' },
    fixedFixture: DEFAULT_HEALTHY_HOST_STATE,
    check: (s) => (UNSAFE_ENV_SOURCE_RE.test(s.serviceRunnerScript)
      ? { ok: false, detail: 'shell-sourcing .env breaks on unquoted spaces and executes arbitrary tokens' }
      : { ok: true }),
  },
  {
    id: 'VAC-HOST-BROWSER-PROFILE-CLEANUP',
    scarOrigin: 'SCAR-031',
    invariant: 'worktree cleanup retires disposable browser profiles without secrets while blocking secrets',
    brokenFixture: {
      ...DEFAULT_HEALTHY_HOST_STATE,
      workspaceCleanup: {
        hasBrowserLocalState: true,
        hasBrowserDefaultDir: true,
        hasSecretFile: false,
        allowedCleanup: false,
      },
    },
    fixedFixture: DEFAULT_HEALTHY_HOST_STATE,
    check: (s) => {
      const w = s.workspaceCleanup;
      const isDisposable = w.hasBrowserLocalState && w.hasBrowserDefaultDir && !w.hasSecretFile;
      if (w.hasSecretFile && w.allowedCleanup) return { ok: false, detail: 'cleanup allowed secret-bearing profile' };
      if (isDisposable && !w.allowedCleanup) return { ok: false, detail: 'disposable browser profile deadlocked cleanup' };
      return { ok: true };
    },
  },
  {
    id: 'VAC-HOST-NATIVE-CUTOVER-PARITY',
    scarOrigin: 'SCAR-032',
    invariant: 'native host daemons never call docker/limactl or hardcode Lima docker.sock without a native runtime guard',
    brokenFixture: {
      ...DEFAULT_HEALTHY_HOST_STATE,
      nativeDaemonScript: 'export DOCKER_HOST="unix://$HOME/.lima/example-vm/sock/docker.sock"\ndocker exec app-prod-api-1 node cli.ts',
    },
    fixedFixture: DEFAULT_HEALTHY_HOST_STATE,
    check: (s) => (UNGUARDED_DOCKER_RE.test(s.nativeDaemonScript) && !NATIVE_GUARD_RE.test(s.nativeDaemonScript)
      ? { ok: false, detail: 'native host script invokes docker/lima without a native env-exec/box_native path' }
      : { ok: true }),
  },
  {
    id: 'VAC-HOST-DAEMON-WATCHDOG',
    scarOrigin: 'SCAR-033',
    invariant: 'background daemons have zero failed periodic jobs, fresh heartbeats (<=90s), and zero docker.sock errors',
    brokenFixture: {
      ...DEFAULT_HEALTHY_HOST_STATE,
      daemonWatchdog: {
        failedPeriodicJobs: ['com.example.periodic-triage'],
        maxHeartbeatAgeSec: 3600,
        hasDockerSockErrors: true,
      },
    },
    fixedFixture: DEFAULT_HEALTHY_HOST_STATE,
    check: (s) => {
      const w = s.daemonWatchdog;
      if (w.failedPeriodicJobs.length > 0) {
        return { ok: false, detail: `failed periodic job(s): ${w.failedPeriodicJobs.join(', ')}` };
      }
      if (w.maxHeartbeatAgeSec > 90) {
        return { ok: false, detail: `stale daemon heartbeat (${w.maxHeartbeatAgeSec}s > 90s)` };
      }
      if (w.hasDockerSockErrors) {
        return { ok: false, detail: 'daemon output reports docker.sock connection failures on native host' };
      }
      return { ok: true };
    },
  },
  {
    id: 'VAC-GATE-NO-SILENT-STALE-PUSH',
    scarOrigin: 'SCAR-034',
    invariant: 'land/release gates fail closed on non-zero git push or failing journey/check exit codes',
    brokenFixture: {
      ...DEFAULT_HEALTHY_HOST_STATE,
      landGate: { checksExitCode: 1, pushExitCode: 1, allowedMergeOrSkip: true },
    },
    fixedFixture: DEFAULT_HEALTHY_HOST_STATE,
    check: (s) => {
      const g = s.landGate;
      if ((g.checksExitCode !== 0 || g.pushExitCode !== 0) && g.allowedMergeOrSkip) {
        return { ok: false, detail: `gate allowed proceeding despite check=${g.checksExitCode} push=${g.pushExitCode}` };
      }
      return { ok: true };
    },
  },
];

export { DEFAULT_HEALTHY_LINUX_PROD_STATE, LINUX_PROD_HOST_VACCINES } from './host-scars-linux.ts';
export type {
  CgroupSliceSample, LinuxEdgeEndpointSample, LinuxPgRuntimeSample, LinuxProdHostState, LinuxSocketListenerSample,
} from './host-scars-linux.ts';
