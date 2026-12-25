#!/usr/bin/env node
// Compatibility command. Use siso-showcase for new scripts.
import { main } from './siso-showcase.ts'
export { main }

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
