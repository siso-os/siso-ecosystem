// Door: the agent surface. Organ catalog (generated from the registry), intent query with a 180-token budget,
// real-compiler spec validation, and the MCP JSON-RPC protocol. The stdio server lives in bin/siso-ui-bank-mcp.ts.
export { KEYWORDS, buildCatalog, organIn } from "./organ-catalog.core.ts";
export type { CatalogOrgan, Weight } from "./organ-catalog.core.ts";
export { TOKEN_BUDGET, approxTokens, tokens, scoreOrgans, guessEntity, cleanFields, starterSpec, fitBudget, queryBank, specTemplate } from "./query.core.ts";
export type { StarterSpec, QueryInput, QueryResult, Answer, Scored } from "./query.core.ts";
export { MAX_ERRORS, validateSpec } from "./validate-spec.core.ts";
export type { SpecCheck } from "./validate-spec.core.ts";
export { SERVER_INFO, PROTOCOL_VERSIONS, RPC, TOOLS, callTool, handleMessage } from "./protocol.core.ts";
export type { Deps, RpcResponse, ToolResult } from "./protocol.core.ts";
