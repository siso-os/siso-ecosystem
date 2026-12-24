// The mutation tool's test starter, without a start: runs a toy repo's own small test files inside this process and answers
// as `node --test` would. It reads the files where the tool put them (or the text the tool holds in memory), so a mutant the
// tool did not write is not seen. A toy test imports node:test, node:assert and files of its repo; nothing it does may loop.
import { readFileSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { field, readJsonOrNull, textOf } from '../packages/contract/contract.api.ts'
import type { runGroup, RunResult } from '../packages/teeth/mutants.api.ts'

type Told = readonly [name: string, run: () => unknown]
interface Held { readonly targetUrl: string; readonly source: string; readonly hitFile: string }

const asUrl = (code: string): string => `data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(code))}`

/** A file's text, with every file of the repo that it imports put into it, theirs too. */
function whole(path: string, held: Held | null): string {
  const mine = held !== null && held.targetUrl === pathToFileURL(path).href
  if (mine) writeFileSync(held.hitFile, '1')
  return (mine ? held.source : readFileSync(path, 'utf8')).replace(/from '(\.[^']+)'/g, (_, spec: string) =>
    `from ${JSON.stringify(asUrl(`const console = { log() {} };${whole(join(dirname(path), spec), held)}`))}`)
}
async function testsOf(path: string, held: Held | null): Promise<readonly Told[]> {
  const text = whole(path, held).replace("import { test } from 'node:test'", 'export const told = []; const test = (...t) => told.push(t)')
  const loaded = await import(asUrl(text)) as { readonly told?: readonly Told[] }
  return loaded.told ?? []
}

/** A starter for `main` and `measure`; `trees` collects every directory a run was given. */
export const toyGroup = (trees = new Set<string>()): typeof runGroup => async (argv, cwd, env): Promise<RunResult> => {
  trees.add(cwd)
  const patch = env['SISO_SCHEMATA_PATCH'], kept = patch === undefined ? null : readJsonOrNull(patch), at = (key: string): string => textOf(field(kept, key))
  const held: Held | null = kept === null ? null : { targetUrl: at('targetUrl'), source: at('source'), hitFile: at('hitFile') }
  const only = argv.find((a) => a.startsWith('--test-name-pattern='))?.slice('--test-name-pattern='.length), lines: string[] = []
  let failure: string | undefined
  for (const file of argv.filter((a) => a.endsWith('.test.ts'))) {
    try {
      for (const [name, run] of await testsOf(join(cwd, file), held)) {
        if (only !== undefined && !new RegExp(only).test(name)) continue
        let word = 'ok'
        try { await run() } catch { word = 'not ok'; failure ??= name }
        lines.push(`${word} ${lines.length + 1} - ${name}`)
      }
    } catch (e) { failure ??= file; lines.push(`not ok ${lines.length + 1} - ${file}`, String(e)) } // the file did not load
  }
  return { code: failure === undefined ? 0 : 1, timedOut: false, ms: 1, tail: lines.join('\n'), ...(failure === undefined ? {} : { failure }) }
}
