#!/usr/bin/env node
// Compatibility command. Use siso-cockpit for new scripts.
import { main } from './siso-cockpit.ts'
export { main }

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
