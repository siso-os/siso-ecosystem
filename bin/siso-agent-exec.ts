#!/usr/bin/env node
// siso-agent-exec: run an agent's shell command where it cannot touch the enforcement plane or read a secret, however
// the command is spelled. The hook guards read command text, so an indirection (a script file, `npm run`, `make`,
// base64, a variable) walked past them (re-audit #2, P10: 479 of 807 probes blocked). This wrapper does not read the
// command at all: it runs it in the bwrap sandbox (packages/deploy/bwrap-sandbox.ts: no network, no host home, seccomp,
// resource caps, a wall-clock limit) with the repo writable, every ENFORCEMENT_PLANE path mounted back read-only over
// itself, and every secret-shaped file in the repo unreadable.
//   siso-agent-exec.ts [--repo DIR] [--timeout-ms N] [--net] -- <command> [args...]
//   siso-agent-exec.ts [--repo DIR] -- 'a shell line'          (one argument runs under sh -c)
// Exit: the command's exit code; 124 on timeout; 2 usage; 126 the sandbox cannot run here (fails closed, never unboxed).
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { ENFORCEMENT_PLANE } from '../.agents/hooks/index.ts'
import { SANDBOX_NODE, bwrapAvailable, runInSandbox } from '../packages/deploy/index.ts'

export const DEFAULT_TIMEOUT_MS = 120_000
/** File names that hold secrets: unreadable inside (an .example or .sample stays readable). */
const SECRET_FILE = /^(?:\.env(?:\.(?!example$|sample$|template$)[\w.-]+)?|[\w.-]+\.env|\.dev\.vars(?:\.[\w-]+)?|\.envrc|\.netrc|\.pgpass|\.npmrc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|[\w.-]+\.(?:pem|p12|pfx|key|keystore|jks|kdbx)|(?:credentials|client_secrets?[\w-]*|service[-_]?account[\w-]*|secrets?)\.(?:json|ya?ml|toml|env|txt))$/i
const SECRET_DIR = new Set(['.credentials', '.secrets', 'secrets'])
const SKIP = new Set(['.git', 'node_modules', '.out', 'scratch'])

/** Every secret-shaped file or directory under `repo` (repo-relative walk, absolute paths out). */
export function secretPaths(repo: string): string[] {
  const out: string[] = []
  const visit = (dir: string, depth: number): void => {
    if (depth > 12) return
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, e.name)
      if (e.isDirectory()) { if (SECRET_DIR.has(e.name)) out.push(abs); else if (!SKIP.has(e.name)) visit(abs, depth + 1) }
      else if ((e.isFile() || e.isSymbolicLink()) && SECRET_FILE.test(e.name)) out.push(abs)
    }
  }
  visit(repo, 0)
  const cacheKey = join(repo, '.git', 'siso-cache-key') // siso-check's gate-cache HMAC key: an agent that reads it can forge a green
  if (existsSync(cacheKey)) out.push(cacheKey)
  return out.toSorted()
}

/**
 * Project files that left ENFORCEMENT_PLANE in 2.25.0 (no CODEOWNERS or flywheel churn on a dependency bump) but still
 * steer what runs: a sandboxed call must not rewrite package.json scripts or tsconfig strictness behind the locks' back.
 */
const SANDBOX_READ_ONLY = ['package.json', 'package-lock.json', 'tsconfig.json', '.gitignore'] as const
/** The enforcement paths that exist under `repo`, absolute: each is mounted read-only over itself. */
export const planePaths = (repo: string): string[] =>
  [...ENFORCEMENT_PLANE, ...SANDBOX_READ_ONLY].map((p) => join(repo, p.replace(/\/$/, ''))).filter((p) => existsSync(p))

export interface ExecResult { readonly code: number; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean }

export async function agentExec(repo: string, cmd: readonly string[], o: { timeoutMs?: number; net?: boolean } = {}): Promise<ExecResult> {
  if (!bwrapAvailable()) return { code: 126, stdout: '', stderr: 'siso-agent-exec: the hardened bwrap sandbox cannot run here (bwrap with --disable-userns, seccomp and prlimit are required); refusing to run the command unboxed\n', timedOut: false }
  const root = resolve(repo)
  const argv = cmd.length === 1 ? ['/usr/bin/sh', '-c', cmd[0] ?? ''] : [...cmd]
  const r = await runInSandbox({
    scratch: root, cmd: argv, roOverlays: planePaths(root), hide: secretPaths(root), net: o.net === true, timeoutMs: o.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    env: { PATH: `${join(root, 'node_modules', '.bin')}:${SANDBOX_NODE}/bin:/usr/bin`, npm_config_update_notifier: 'false', npm_config_cache: '/tmp/.npm' },
  })
  return { code: r.timedOut ? 124 : (r.code ?? 128), stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut }
}

export async function main(args: readonly string[]): Promise<number> {
  const dash = args.indexOf('--')
  if (dash < 0 || dash === args.length - 1) { process.stderr.write('usage: siso-agent-exec.ts [--repo DIR] [--timeout-ms N] [--net] -- <command> [args...]\n'); return 2 }
  let v
  try { v = parseArgs({ args: args.slice(0, dash), options: { repo: { type: 'string', default: '.' }, 'timeout-ms': { type: 'string' }, net: { type: 'boolean', default: false } } }).values } catch (e) { process.stderr.write(`siso-agent-exec: ${e instanceof Error ? e.message : String(e)}\n`); return 2 }
  const timeoutMs = v['timeout-ms'] === undefined ? DEFAULT_TIMEOUT_MS : Number(v['timeout-ms'])
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) { process.stderr.write('siso-agent-exec: --timeout-ms takes a positive integer\n'); return 2 }
  const r = await agentExec(v.repo, args.slice(dash + 1), { timeoutMs, net: v.net })
  process.stdout.write(r.stdout)
  process.stderr.write(r.stderr)
  return r.code
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2))
