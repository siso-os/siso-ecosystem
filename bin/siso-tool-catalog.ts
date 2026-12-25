#!/usr/bin/env node
// siso-tool-catalog: runs checkToolCatalog on this repo's UI Bank MCP tool list on every change.
// Exit 0 clean, 1 findings.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { checkToolCatalog } from '../packages/agent-kit/index.ts';
import type { ToolDef } from '../packages/agent-kit/index.ts';
import { TOOLS } from '../packs/ui-bank/packages/mcp/index.ts';

interface Io { readonly out: (s: string) => void; readonly err: (s: string) => void }
const defaultIo: Io = { out: (s) => { process.stdout.write(s); }, err: (s) => { process.stderr.write(s); } };

/** Checks the given MCP tool definitions with checkToolCatalog and writes a verdict to io. */
export function runToolCatalog(tools: readonly ToolDef[], io: Io = defaultIo): number {
  const findings = checkToolCatalog({ deferredLookup: false, tools });
  if (findings.length > 0) {
    for (const f of findings) io.err(`siso-tool-catalog: ${f.rule} (${f.tool}): ${f.message}. ${f.fix}\n`);
    return 1;
  }
  io.out(`siso-tool-catalog: ok, ${String(tools.length)} tools\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const tools: ToolDef[] = TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchemaType: t.inputSchema.type }));
  process.exitCode = runToolCatalog(tools);
}
