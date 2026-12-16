// cap-box: run a command in the bwrap sandbox (packages/deploy: --unshare-all, so a new net and pid namespace, plus
// --die-with-parent, the seccomp filter and the memory and process limits) with exactly one way out: the cap-proxy's
// Unix socket, bound in alone. The child's environment holds the socket path and one phantom token per rule
// (CAP_TOKEN_<RULE_ID>); it holds no secret byte, and a spec whose own env would carry one is refused before launch.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInSandbox } from '../deploy/index.ts'
import { startCapProxy } from './cap-proxy.ts'
import type { CapLogEntry, CapRule } from './cap-proxy.ts'

export interface CapBoxSpec {
  readonly cmd: readonly string[]; readonly scratch: string; readonly rules: readonly CapRule[]
  readonly env?: Readonly<Record<string, string>>; readonly roBinds?: readonly string[]; readonly timeoutMs?: number
}
export interface CapBoxResult {
  readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean
  readonly log: readonly CapLogEntry[]; readonly env: Readonly<Record<string, string>>
}

/** CAP_TOKEN_<ID>: the rule id upper-cased, anything not a letter or digit an underscore. */
export const tokenVar = (id: string): string => `CAP_TOKEN_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`

export async function runCapBox(spec: CapBoxSpec): Promise<CapBoxResult> {
  const leaked = spec.rules.find((r) => Object.values(spec.env ?? {}).some((v) => v.includes(r.inject.secret)))
  if (leaked) throw new Error(`cap-box: the env given for the child carries the secret of rule ${leaked.id}`)
  const dir = mkdtempSync(join(tmpdir(), 'siso-cap-'))
  const socketPath = join(dir, 'cap.sock')
  const proxy = await startCapProxy(socketPath, spec.rules)
  try {
    const env: Record<string, string> = { ...spec.env, CAP_PROXY_SOCKET: socketPath }
    for (const [id, token] of Object.entries(proxy.tokens)) env[tokenVar(id)] = token
    const r = await runInSandbox({ scratch: spec.scratch, cmd: [...spec.cmd], rwBinds: [socketPath],
      roBinds: [...spec.roBinds ?? []], env, net: false, timeoutMs: spec.timeoutMs ?? 20_000 })
    return { code: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut, log: proxy.log, env }
  } finally {
    await proxy.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
