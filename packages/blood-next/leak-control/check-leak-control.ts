// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const refusal = '[check] rejected service_wiring: cannot provide `std.sys.Env`: package does not declare capability `.Env` (main) at leak_env.blood:'

// Blood loads every sibling source. Give each entry its own package, store and output.
export function checkLeakControl(compiler = 'blood'): string {
  const root = mkdtempSync(join(tmpdir(), 'blood-control-'))
  function compile(control: 'pure' | 'granted' | 'denied'): string {
    const entry = control === 'pure' ? 'clean_pure.blood' : 'leak_env.blood'
    const caps = control === 'granted' ? '[.Env]' : '[]'
    const cwd = join(root, control)
    mkdirSync(cwd)
    copyFileSync(join(import.meta.dirname, entry), join(cwd, entry))
    writeFileSync(join(cwd, 'package.blood'), `Package {
    name: "leak_control"
    version: "0.1.0"
    caps: ${caps}
}
`)
    const build = spawnSync(compiler, ['--db', join(cwd, 'db'), '--no-color', 'build', 'main', '--emit', 'ir', '-o', 'out'], {
      cwd, encoding: 'utf8', timeout: 60_000,
    })
    if (build.error) throw build.error
    const log = (build.stdout + build.stderr).trim()
    if (control === 'denied') {
      if (build.status === 1 && log.startsWith(refusal) && log.endsWith('error: 1 definition(s) refused')) return log
    } else if (build.status === 0 && readdirSync(join(cwd, 'out')).some((file) => file.endsWith('.ll'))) return log
    throw new Error(`${entry} caps: ${caps} unexpected compiler result (${build.signal ?? build.status}): ${log}`)
  }
  try {
    return [compile('pure'), compile('granted'), compile('denied')].join('\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.stdout.write(checkLeakControl() + '\n')
