// Mutation score of a change: one mutant per changed line, killed by its covering tests (packages/teeth/diff-mutants.ts).
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { main, mergeMain, realIo, wallTestsMain } from '../packages/teeth/mutants.api.ts'
export * from '../packages/teeth/mutants.api.ts'

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const argv = process.argv.slice(2)
  try { process.exitCode = argv.includes('--merge') ? mergeMain(argv) : argv.includes('--behind-wall') ? await wallTestsMain(argv, realIo) : await main(argv) }
  catch (e: unknown) { process.stderr.write(`diff-mutants: ${String(e)}\n`); process.exitCode = 2 }
}
