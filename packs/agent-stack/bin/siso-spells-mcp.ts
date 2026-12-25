#!/usr/bin/env node
// siso-spells-mcp: two-tool MCP server (stdio, newline-delimited JSON-RPC 2.0) over sealed spells and the steward wire.
//   node bin/siso-spells-mcp.ts            serve on stdin/stdout (protocol only on stdout; diagnostics on stderr)
//   node bin/siso-spells-mcp.ts --tools    print the two tool definitions and exit
// Env: SISO_SPELL_ROOTS, SISO_WORLD_SPELLBOOK_DIR, SISO_GQ_ATLAS_DIR, SISO_BEDROCK_DIR, SISO_SPELLS_STATE_DIR.
import { createInterface } from 'node:readline'
import { RPC, TOOLS, handleMessage } from '../src/spells-mcp.ts'
import { parseJson } from '../src/parse-json.ts'

export async function serve(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (line.trim() === '') continue
    let msg: unknown
    try { msg = parseJson(line) } catch {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: RPC.parse, message: 'parse error' } })}\n`)
      continue
    }
    const reply = handleMessage(msg)
    if (reply) output.write(`${JSON.stringify(reply)}\n`)
  }
}

if (import.meta.main) {
  if (process.argv.includes('--tools')) console.log(JSON.stringify(TOOLS, null, 2))
  else serve().catch((e: unknown) => { process.stderr.write(`siso-spells-mcp: ${e instanceof Error ? e.message : String(e)}\n`); process.exitCode = 1 })
}
