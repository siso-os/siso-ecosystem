// agent-browser-driver: thin zero-dep subprocess adapter for Vercel Labs' `agent-browser` Rust CLI.
// Safety: dev-fuzz-guard (assertDrillOrigin) runs BEFORE any process spawns, and `--allowed-domains <host>`
// binds Chromium itself to the verified origin so JS/meta redirects cannot escape to LIVE or third-party hosts.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { assertDrillOrigin, classifyOrigin } from './dev-fuzz-guard.ts';

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 30_000;
const REF_LINE = /^\s*-\s+([a-z][a-z0-9_-]*)(?:\s+"([^"]*)")?[^\n]*\[(?:[^\]\n]*,\s*)?ref=(e\d+)\]/i;
const AT_REF_LINE = /^\s*(@e\d+)\s+([a-z][a-z0-9_-]*)(?:\s+"([^"]*)")?/i;

export interface AgentBrowserRef {
  readonly ref: string;
  readonly role: string;
  readonly name: string;
}
export interface AgentBrowserRunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}
export type AgentBrowserRunner = (bin: string, args: readonly string[]) => Promise<AgentBrowserRunResult>;

export interface AgentBrowserDriverOptions {
  readonly bin?: string;
  readonly session?: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly runner?: AgentBrowserRunner;
  readonly env?: NodeJS.ProcessEnv;
}

export interface AgentBrowserDriver {
  readonly name: 'agent-browser';
  goto(url: string): Promise<void>;
  content(): Promise<string>;
  url(): string;
  snapshotInteractive(): Promise<string>;
  snapshotFull(): Promise<string>;
  diffSnapshot(): Promise<string>;
  errors(opts?: { readonly clear?: boolean }): Promise<string>;
  console(opts?: { readonly clear?: boolean }): Promise<string>;
  evalJs(expression: string): Promise<string>;
  setViewport(width: number, height: number): Promise<void>;
  clickRef(ref: string): Promise<void>;
  click(target: { role: string; name: string; index: number }): Promise<void>;
  screenshot(path: string): Promise<void>;
  close(): Promise<void>;
}

const isMissingErr = (e: unknown): boolean => typeof e === 'object' && e !== null && 'code' in e && e.code === 'ENOENT';

function makeExecRunner(env: NodeJS.ProcessEnv = process.env): AgentBrowserRunner {
  return async (bin, args) => {
    try {
      const r = await execFileAsync(bin, [...args], { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 16 << 20, env });
      return { code: 0, stdout: r.stdout, stderr: r.stderr };
    } catch (e) {
      if (isMissingErr(e)) {
        return { code: 127, stdout: '', stderr: 'agent-browser is MISSING: install via `npm i -g agent-browser` (vercel-labs/agent-browser)' };
      }
      const err = e as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      return { code: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? err.message ?? String(e) };
    }
  };
}

/** Parse interactive `@e` refs from `agent-browser snapshot -i` output. */
export function parseAgentBrowserRefs(snapshotText: string): AgentBrowserRef[] {
  const out: AgentBrowserRef[] = [];
  for (const line of snapshotText.split('\n')) {
    const m = REF_LINE.exec(line);
    if (m !== null) {
      out.push({ ref: `@${m[3] ?? ''}`, role: (m[1] ?? '').toLowerCase(), name: m[2] ?? '' });
    } else {
      const a = AT_REF_LINE.exec(line);
      if (a !== null) out.push({ ref: a[1] ?? '', role: (a[2] ?? '').toLowerCase(), name: a[3] ?? '' });
    }
  }
  return out;
}

/** Probe whether `agent-browser` is installed; returns version string or null. */
export async function probeAgentBrowser(opts: { readonly bin?: string; readonly runner?: AgentBrowserRunner } = {}): Promise<string | null> {
  const run = opts.runner ?? makeExecRunner();
  const r = await run(opts.bin ?? 'agent-browser', ['--version']);
  return r.code === 0 && r.stdout.trim() !== '' ? r.stdout.trim() : null;
}

/** First-class `agent-browser` driver behind dev-fuzz-guard + `--allowed-domains`. Refuses LIVE/prod BEFORE spawning. */
export function createAgentBrowserDriver(opts: AgentBrowserDriverOptions = {}): AgentBrowserDriver {
  const bin = opts.bin ?? 'agent-browser';
  const session = opts.session ?? `siso-ui-${randomUUID().slice(0, 8)}`;
  const run = opts.runner ?? makeExecRunner(opts.env);
  let currentUrl = '';
  let opened = false;

  const exec = async (args: readonly string[]): Promise<string> => {
    const r = await run(bin, ['--session', session, ...args]);
    if (r.code !== 0) {
      const detail = (r.stderr || r.stdout).trim() || `exit ${String(r.code)}`;
      throw new Error(`siso-ui(agent-browser): ${detail}`);
    }
    return r.stdout;
  };

  const goto = async (url: string): Promise<void> => {
    const verdict = classifyOrigin(url);
    if (!verdict.allowed) throw new Error(`siso-ui: REFUSED ${url}: ${verdict.reason}`);
    assertDrillOrigin(url);
    const host = new URL(url).hostname;
    const headerArgs = opts.headers !== undefined && Object.keys(opts.headers).length > 0
      ? ['--headers', JSON.stringify(opts.headers)]
      : [];
    try {
      await exec(['--allowed-domains', host, ...headerArgs, 'open', url]);
    } catch (e) {
      await run(bin, ['--session', session, 'close']);
      throw e;
    }
    currentUrl = url;
    opened = true;
  };

  const unwrapJsonString = (raw: string): string => {
    const trimmed = raw.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed === 'string') return parsed;
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
      }
    }
    return raw;
  };

  const content = async (): Promise<string> => unwrapJsonString(await exec(['eval', 'document.documentElement.outerHTML']));

  const evalJs = async (expression: string): Promise<string> => unwrapJsonString(await exec(['eval', expression]));

  const errors = async (eOpts: { readonly clear?: boolean } = {}): Promise<string> =>
    exec(eOpts.clear ? ['errors', '--clear'] : ['errors']);

  const consoleLogs = async (cOpts: { readonly clear?: boolean } = {}): Promise<string> =>
    exec(cOpts.clear ? ['console', '--clear'] : ['console']);

  const setViewport = async (width: number, height: number): Promise<void> => {
    await exec(['set', 'viewport', String(width), String(height)]);
  };

  const clickRef = async (ref: string): Promise<void> => {
    const normalized = ref.startsWith('@') ? ref : `@${ref}`;
    if (!/^@e\d+$/.test(normalized)) throw new Error(`siso-ui(agent-browser): invalid ref "${ref}" (expected @e1)`);
    await exec(['click', normalized]);
  };

  const click = async (target: { role: string; name: string; index: number }): Promise<void> => {
    const refs = parseAgentBrowserRefs(await exec(['snapshot', '-i']));
    const wantRole = target.role.toLowerCase();
    const pick = refs.filter((r) => r.role === wantRole && r.name === target.name)[target.index];
    if (pick === undefined) throw new Error(`siso-ui(agent-browser): no ${target.role} ${JSON.stringify(target.name)} on ${currentUrl}`);
    await exec(['click', pick.ref]);
  };

  const screenshot = async (path: string): Promise<void> => {
    mkdirSync(dirname(path), { recursive: true });
    await exec(['screenshot', path, '--full']);
  };

  const close = async (): Promise<void> => {
    if (!opened) return;
    opened = false;
    await run(bin, ['--session', session, 'close']);
  };

  return {
    name: 'agent-browser',
    goto,
    content,
    url: () => currentUrl,
    snapshotInteractive: () => exec(['snapshot', '-i']),
    snapshotFull: () => exec(['snapshot']),
    diffSnapshot: () => exec(['diff', 'snapshot']),
    errors,
    console: consoleLogs,
    evalJs,
    setViewport,
    clickRef,
    click,
    screenshot,
    close,
  };
}
