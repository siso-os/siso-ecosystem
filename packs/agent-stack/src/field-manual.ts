// src/field-manual.ts — Renders and atomically writes the auto-generated on-demand SISO Supercharged Agent Field Manual.
// Re-exports machine discovery primitives. OSS-clean: zero hardcoded client names or private paths.
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { runAtomicWrite } from './atomic-write.ts'
import { CAST_ABI_SCHEMA, EXIT_FAIL, EXIT_OK } from './forge/forge-abi.ts'
import { reportUnlessMissing } from './report-error.ts'

export * from './field-manual-scan.ts'
export * from './field-manual-render.ts'
import { renderFieldManual, type FieldManualOptions, type FieldManualResult } from './field-manual-render.ts'
export const DEFAULT_MANUAL_REL = '.siso/SUPERCHARGED.md'

export function writeFieldManual(opts: FieldManualOptions & { readonly dryRun?: boolean } = {}): FieldManualResult {
  const t0 = performance.now()
  const homeDir = opts.homeDir ?? homedir()
  const outPath = resolve(opts.outPath ?? join(homeDir, DEFAULT_MANUAL_REL))
  const rendered = renderFieldManual({ ...opts, homeDir })
  const dryRun = opts.dryRun === true
  const writeRep = runAtomicWrite({
    target: outPath,
    format: 'text',
    minBytes: 512,
    minRows: 20,
    content: rendered.markdown,
    dryRun,
  })
  return {
    schema: CAST_ABI_SCHEMA,
    ok: writeRep.ok,
    exitCode: writeRep.ok ? EXIT_OK : EXIT_FAIL,
    scriptId: 'siso-field-manual',
    outPath,
    bytes: rendered.bytes,
    sha256: rendered.sha256,
    written: writeRep.written,
    dryRun,
    markdown: rendered.markdown,
    machine: rendered.machine,
    ecosystem: rendered.ecosystem,
    wallMs: Number((performance.now() - t0).toFixed(3)),
    tokens: 0,
    costUsd: 0,
  }
}

export function refreshFieldManualIfStale(
  opts: FieldManualOptions & { readonly maxAgeSeconds: number; readonly dryRun?: boolean },
): { readonly refreshed: boolean; readonly ageSeconds: number | null; readonly outPath: string; readonly result: FieldManualResult | null } {
  const homeDir = opts.homeDir ?? homedir()
  const outPath = resolve(opts.outPath ?? join(homeDir, DEFAULT_MANUAL_REL))
  if (existsSync(outPath)) {
    try {
      const ageSeconds = Math.max(0, (Date.now() - statSync(outPath).mtimeMs) / 1000)
      if (ageSeconds < opts.maxAgeSeconds) {
        return { refreshed: false, ageSeconds: Number(ageSeconds.toFixed(1)), outPath, result: null }
      }
    } catch (error) { reportUnlessMissing('field manual age unreadable, regenerating', error) }
  }
  const result = writeFieldManual({ ...opts, homeDir, outPath })
  return { refreshed: result.written, ageSeconds: null, outPath, result }
}
