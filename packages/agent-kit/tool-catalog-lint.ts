// tool-catalog-lint: deterministic checks for MCP/agent tool catalogs (count/deferral, schema, descriptions, latency).
// Pure: no I/O, no clock, no randomness.

export interface ToolDef {
  readonly name: string;
  readonly description: string;
  readonly inputSchemaType: string;
  readonly p95LatencyMs?: number;
}

export interface ToolCatalog {
  readonly deferredLookup: boolean;
  readonly tools: readonly ToolDef[];
}

export interface ToolCatalogOptions {
  readonly maxEagerTools?: number;
  readonly maxLatencyMs?: number;
}

export interface ToolCatalogFinding {
  readonly rule: 'too-many-eager-tools' | 'duplicate-tool' | 'missing-description' | 'bad-input-schema' | 'slow-tool';
  readonly tool: string;
  readonly message: string;
  readonly fix: string;
}

const DEFAULT_MAX_EAGER = 10;
const DEFAULT_MAX_LATENCY_MS = 2000;

/** Checks an agent tool catalog for tool sprawl, duplicates, missing descriptions, bad schemas and slow p95 latency. */
export function checkToolCatalog(catalog: ToolCatalog, opts: ToolCatalogOptions = {}): ToolCatalogFinding[] {
  const maxEager = opts.maxEagerTools ?? DEFAULT_MAX_EAGER;
  const maxLatencyMs = opts.maxLatencyMs ?? DEFAULT_MAX_LATENCY_MS;
  const findings: ToolCatalogFinding[] = [];

  if (!catalog.deferredLookup && catalog.tools.length > maxEager) {
    findings.push({
      rule: 'too-many-eager-tools',
      tool: '*',
      message: `${String(catalog.tools.length)} tools exposed eagerly (limit ${String(maxEager)} without deferredLookup)`,
      fix: 'Enable deferredLookup (show names and load schemas on demand) or merge small tools into whole-job tools.',
    });
  }
  const seen = new Set<string>();
  for (const tool of catalog.tools) {
    const key = tool.name.trim();
    if (seen.has(key)) {
      findings.push({
        rule: 'duplicate-tool',
        tool: key,
        message: `duplicate tool name "${key}"`,
        fix: 'Give every tool a unique name.',
      });
    }
    seen.add(key);
    if (tool.description.trim() === '') {
      findings.push({
        rule: 'missing-description',
        tool: key,
        message: `tool "${key}" has an empty description`,
        fix: 'Describe when to call this tool and what it returns in one clear sentence.',
      });
    }
    if (tool.inputSchemaType !== 'object') {
      findings.push({
        rule: 'bad-input-schema',
        tool: key,
        message: `tool "${key}" inputSchemaType is "${tool.inputSchemaType}" (expected "object")`,
        fix: 'Define a JSON Schema object for the tool input.',
      });
    }
    if (tool.p95LatencyMs !== undefined && (!Number.isFinite(tool.p95LatencyMs) || tool.p95LatencyMs > maxLatencyMs)) {
      findings.push({
        rule: 'slow-tool',
        tool: key,
        message: `tool "${key}" p95 latency ${String(tool.p95LatencyMs)}ms exceeds ${String(maxLatencyMs)}ms`,
        fix: 'Speed up the tool or run it asynchronously with a completion notification.',
      });
    }
  }
  return findings;
}
