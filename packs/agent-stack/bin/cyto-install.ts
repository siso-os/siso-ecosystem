#!/usr/bin/env node
// Compatibility command. Use siso-install for new scripts.
import { main } from './siso-install.ts'
export { main }

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
