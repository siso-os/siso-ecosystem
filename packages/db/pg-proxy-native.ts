// SPDX-License-Identifier: MIT
// Single trusted worker. Only RESET after the client's last ReadyForQuery.
// Sequence increments (including identity defaults) are not transactional.
// Use a full database clone for workloads that require fresh sequences.
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createConnection } from 'node:net'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { field, parseJson } from '../contract/contract.api.ts'

export interface CloneResult {
  readonly mode: 'reflink' | 'clonefile' | 'copy'
  readonly files: number
  readonly bytes: number
  readonly elapsed_ms: number
}

export interface ProxyStats {
  readonly resets: number
  readonly avg_us: number
  readonly p95_us: number
  readonly tx_depth: number
  readonly state: 'T' | 'E' | '!'
}

export interface NativeProxy {
  readonly port: number
  reset(): Promise<number>
  stats(): Promise<ProxyStats>
  close(): Promise<void>
}

function value(obj: unknown, key: string): number {
  const n = field(obj, key)
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new Error(`pg-proxy: invalid ${key}`)
  return n
}

export async function cloneDir(binary: string, src: string, dst: string, timeoutMs = 300_000): Promise<CloneResult> {
  const { stdout } = await promisify(execFile)(binary, ['clone-dir', src, dst], { timeout: timeoutMs })
  const data = parseJson(stdout), mode = field(data, 'mode')
  if (mode !== 'copy' && mode !== 'reflink' && mode !== 'clonefile') throw new Error('pg-proxy: invalid clone mode')
  return { mode, files: value(data, 'files'), bytes: value(data, 'bytes'), elapsed_ms: value(data, 'elapsed_ms') }
}

function parseStats(line: string): ProxyStats {
  const data = parseJson(line), state = field(data, 'state')
  if (state !== 'T' && state !== 'E' && state !== '!') throw new Error('pg-proxy: invalid backend status')
  return { state, resets: value(data, 'resets'), avg_us: value(data, 'avg_us'), p95_us: value(data, 'p95_us'), tx_depth: value(data, 'tx_depth') }
}

const host = '127.0.0.1'

/** Let the kernel allocate both proxy ports. Reuse the control connection for every reset. */
export async function startProxy(binary: string, upstreamPort: number, database: string, user: string): Promise<NativeProxy> {
  const child = spawn(binary, ['serve', '--upstream', `${host}:${upstreamPort}`, '--listen', `${host}:0`,
    '--control', `${host}:0`, '--db', database, '--user', user], { stdio: ['ignore', 'pipe', 'inherit'] })
  const stopped = new Promise<void>((resolve) => { child.once('close', () => { resolve() }) })
  const ready = createInterface({ input: child.stdout })
  try {
    const line = await new Promise<string>((resolve, reject) => {
      child.once('error', reject)
      ready.once('line', resolve)
      ready.once('close', () => { reject(new Error('pg-proxy exited before READY')) })
    })
    const match = /^READY 127\.0\.0\.1:(\d+) 127\.0\.0\.1:(\d+)$/.exec(line)
    if (!match) throw new Error('pg-proxy: invalid READY')
    const socket = createConnection({ host, port: Number(match[2]) }).setNoDelay()
    await once(socket, 'connect')
    const reader = createInterface({ input: socket })
    const lines = reader[Symbol.asyncIterator]()
    let chain = Promise.resolve()
    const command = (cmd: string): Promise<string> => {
      const result = chain.then(async () => {
        if (socket.destroyed) throw new Error('pg-proxy: control socket closed')
        socket.write(`${cmd}\n`)
        const response = await lines.next()
        if (response.done) throw new Error('pg-proxy: missing response')
        if (response.value.startsWith('ERR ')) throw new Error(response.value)
        return response.value
      })
      chain = result.then(() => undefined, () => undefined)
      return result
    }
    return {
      port: Number(match[1]),
      async reset() {
        const msg = await command('RESET')
        if (!/^OK \d+$/.test(msg)) throw new Error('pg-proxy: malformed RESET response')
        return Number(msg.slice(3))
      },
      async stats() { return parseStats(await command('STATS')) },
      async close() {
        try {
          if (await command('SHUTDOWN') !== 'OK') throw new Error('pg-proxy: shutdown failed')
        } finally {
          socket.destroy()
          child.kill()
          await stopped
        }
      },
    }
  } catch (e) {
    child.kill()
    await stopped
    throw e
  }
}
