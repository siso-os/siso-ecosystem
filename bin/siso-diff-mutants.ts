// Mutation score of a change: one mutant per changed line, killed by its covering tests (packages/teeth/diff-mutants.ts).
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { main, mergeMain, sharesMain, realIo, wallTestsMain } from '../packages/teeth/mutants.api.ts'
export * from '../packages/teeth/mutants.api.ts'

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const argv = process.argv.slice(2)
  const run = argv.includes('--merge') ? mergeMain : argv.includes('--shares') ? sharesMain : argv.includes('--behind-wall') ? wallTestsMain : main
  try { process.exitCode = await run(argv, realIo) }
  catch (e: unknown) { process.stderr.write(`diff-mutants: ${String(e)}\n`); process.exitCode = 2 }
}
