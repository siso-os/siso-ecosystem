// prod-boot-probe: boots a child service under packages/deploy/bin/egress-trap.ts, collects structured egress telemetry,
// returns deterministic normalized findings (timestamps, PIDs, and temp paths stripped), and unconditionally cleans up
// all child processes and temporary directories.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export const EGRESS_TRAP_PATH = join(import.meta.dirname, 'bin', 'egress-trap.ts');
export const ORIGINAL_HOST_HEADER = 'x-siso-original-host';

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024;
const KILL_GRACE_MS = 250;

export type ProbeTransport = 'fetch' | 'http' | 'https' | 'tls';

export interface ProbeEvent {
  readonly event: 'UNMAPPED_REFUSED' | 'MAPPED_REDIRECT';
  readonly transport: ProbeTransport;
  readonly protocol: string;
  readonly host: string;
  readonly port: number;
  readonly target?: string;
}

export interface ProbeFinding {
  readonly code: 'UNMAPPED_EGRESS_REFUSED' | 'MAPPED_EGRESS_REDIRECT' | 'CHILD_TIMEOUT' | 'CHILD_NONZERO_EXIT' | 'CHILD_SIGNAL';
  readonly severity: 'hard' | 'info';
  readonly transport?: ProbeTransport;
  readonly host?: string;
  readonly port?: number;
  readonly detail: string;
}

export interface ProbeConfig {
  /** Absolute or cwd-relative path to the child entry script (.ts, .mjs, or .js). */
  readonly entry: string;
  /** Optional CLI arguments forwarded to the child entry script. */
  readonly args?: readonly string[];
  /** Optional extra node flags placed before the entry script. */
  readonly nodeArgs?: readonly string[];
  /** Optional working directory for the child process. */
  readonly cwd?: string;
  /** Optional mapping of production hostnames to loopback targets. */
  readonly egressMap?: Readonly<Record<string, string>>;
  /** Optional extra environment variables for the child process. */
  readonly env?: Readonly<Record<string, string>>;
  /** Execution timeout in milliseconds (default 10_000). */
  readonly timeoutMs?: number;
  /** Byte cap per captured stdio stream (default 131_072). */
  readonly maxOutputBytes?: number;
}

export interface ProbeResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly events: readonly ProbeEvent[];
  readonly findings: readonly ProbeFinding[];
  readonly stdout: string;
  readonly stderr: string;
}

function isTransport(v: unknown): v is ProbeTransport {
  return v === 'fetch' || v === 'http' || v === 'https' || v === 'tls';
}

/** Parse a JSONL egress-trap log safely via contract parseJson. Nondeterministic timestamps are dropped. */
export function parseEgressLog(content: string): ProbeEvent[] {
  const events: ProbeEvent[] = [];
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let parsed: unknown;
    try {
      parsed = parseJson(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const event = parsed['event'];
    const transport = parsed['transport'];
    const protocol = parsed['protocol'];
    const host = parsed['host'];
    const port = parsed['port'];
    const target = parsed['target'];
    if ((event !== 'UNMAPPED_REFUSED' && event !== 'MAPPED_REDIRECT') || !isTransport(transport)) continue;
    if (typeof protocol !== 'string' || typeof host !== 'string' || typeof port !== 'number' || !Number.isFinite(port)) continue;
    events.push({
      event,
      transport,
      protocol,
      host,
      port,
      ...(typeof target === 'string' ? { target } : {}),
    });
  }
  return events;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Produce deterministic, deduplicated, sorted probe findings with no timestamps, PIDs, or temp paths. */
export function normalizeProbeFindings(
  events: readonly ProbeEvent[],
  exitCode: number | null,
  signal: NodeJS.Signals | null,
  timedOut: boolean,
): ProbeFinding[] {
  const findings: ProbeFinding[] = [];
  const seen = new Set<string>();
  for (const ev of events) {
    const code: ProbeFinding['code'] = ev.event === 'UNMAPPED_REFUSED' ? 'UNMAPPED_EGRESS_REFUSED' : 'MAPPED_EGRESS_REDIRECT';
    const severity: ProbeFinding['severity'] = ev.event === 'UNMAPPED_REFUSED' ? 'hard' : 'info';
    const key = `${code}|${ev.transport}|${ev.host}|${ev.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({
      code,
      severity,
      transport: ev.transport,
      host: ev.host,
      port: ev.port,
      detail:
        ev.event === 'UNMAPPED_REFUSED'
          ? `unmapped ${ev.transport} egress to ${ev.host}:${ev.port} refused`
          : `mapped ${ev.transport} egress to ${ev.host}:${ev.port} redirected to loopback`,
    });
  }
  if (timedOut) {
    findings.push({ code: 'CHILD_TIMEOUT', severity: 'hard', detail: 'child service exceeded boot probe timeout' });
  } else if (signal !== null) {
    findings.push({ code: 'CHILD_SIGNAL', severity: 'hard', detail: `child service terminated by signal ${signal}` });
  } else if (exitCode !== 0) {
    findings.push({ code: 'CHILD_NONZERO_EXIT', severity: 'hard', detail: `child service exited with code ${String(exitCode)}` });
  }
  return findings.toSorted(
    (a, b) =>
      compareText(a.code, b.code)
      || compareText(a.transport ?? '', b.transport ?? '')
      || compareText(a.host ?? '', b.host ?? '')
      || (a.port ?? 0) - (b.port ?? 0),
  );
}

function appendBounded(chunks: Buffer[], total: { bytes: number }, chunk: Buffer, maxBytes: number): void {
  if (total.bytes >= maxBytes) return;
  const remaining = maxBytes - total.bytes;
  if (chunk.length <= remaining) {
    chunks.push(chunk);
    total.bytes += chunk.length;
  } else {
    chunks.push(chunk.subarray(0, remaining));
    total.bytes = maxBytes;
  }
}

function killProcessTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
    }
  }
}

/** Boot a child service under the egress trap and return deterministic normalized findings. */
export async function runProdBootProbe(config: ProbeConfig): Promise<ProbeResult> {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const tempDir = mkdtempSync(join(tmpdir(), 'siso-boot-probe-'));
  const logPath = join(tempDir, 'egress.jsonl');
  const trapUrl = pathToFileURL(EGRESS_TRAP_PATH).href;
  const childArgs = ['--import', trapUrl, ...(config.nodeArgs ?? []), config.entry, ...(config.args ?? [])];
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...config.env,
    TZ: 'UTC',
    SISO_EGRESS_LOG: logPath,
    SISO_EGRESS_MAP: JSON.stringify(config.egressMap ?? {}),
  };

  let childPid: number | undefined;
  let exitCode: number | null = null;
  let signal: NodeJS.Signals | null = null;
  let timedOut = false;
  let events: ProbeEvent[] = [];
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const outBytes = { bytes: 0 };
  const errBytes = { bytes: 0 };
  let killTimer: NodeJS.Timeout | undefined;
  let timeoutTimer: NodeJS.Timeout | undefined;

  try {
    const child = spawn(process.execPath, childArgs, {
      cwd: config.cwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    childPid = child.pid;

    child.stdout.on('data', (chunk: Buffer) => {
      appendBounded(stdoutChunks, outBytes, chunk, maxOutputBytes);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      appendBounded(stderrChunks, errBytes, chunk, maxOutputBytes);
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error): void => {
        if (settled) return;
        settled = true;
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        if (err !== undefined) reject(err);
        else resolve();
      };

      timeoutTimer = setTimeout(() => {
        timedOut = true;
        killProcessTree(childPid, 'SIGTERM');
        killTimer = setTimeout(() => {
          killProcessTree(childPid, 'SIGKILL');
        }, KILL_GRACE_MS);
        killTimer.unref();
      }, timeoutMs);
      timeoutTimer.unref();

      child.once('error', (err) => {
        done(err);
      });
      child.once('close', (code, sig) => {
        exitCode = code;
        signal = sig;
        done();
      });
    });

    if (existsSync(logPath)) {
      events = parseEgressLog(readFileSync(logPath, 'utf8'));
    }
  } finally {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    if (killTimer !== undefined) clearTimeout(killTimer);
    killProcessTree(childPid, 'SIGKILL');
    rmSync(tempDir, { recursive: true, force: true });
  }

  const findings = normalizeProbeFindings(events, exitCode, signal, timedOut);
  const ok = !findings.some((f) => f.severity === 'hard');
  return {
    ok,
    exitCode,
    signal,
    timedOut,
    events,
    findings,
    stdout: Buffer.concat(stdoutChunks).toString('utf8'),
    stderr: Buffer.concat(stderrChunks).toString('utf8'),
  };
}
