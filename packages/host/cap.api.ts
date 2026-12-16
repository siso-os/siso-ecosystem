// The cap-box door (kept apart from host/index.ts, which the deploy package imports: cap-box imports deploy's
// sandbox, so one door would make a cycle). The phantom-credential proxy, its policy decision, and the sandbox
// launcher that binds only the proxy's socket.
export { addressClass, decide, PHANTOM, redact, startCapProxy } from './cap-proxy.ts'
export type { CapLogEntry, CapProxy, CapRule, Verdict } from './cap-proxy.ts'
export { runCapBox, tokenVar } from './cap-box.ts'
export type { CapBoxResult, CapBoxSpec } from './cap-box.ts'
