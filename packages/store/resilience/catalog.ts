// Which class of failure each primitive here answers. packages/scar-promote reads it: a scar of a class listed here needs no new rule,
// it needs the primitive.
export interface ResilienceGuard { readonly id: string; readonly module: string; readonly classes: readonly string[] }

export const RESILIENCE_CATALOG: readonly ResilienceGuard[] = [
  {
    id: 'egress-relay-guard', module: 'packages/store/resilience/egress-relay-guard.ts',
    classes: ['unbounded-egress-buffer', 'refusal-disarmed-by-loopback', 'false-flowing', 'stale-socket-teardown'],
  },
  {
    id: 'external-write-guard', module: 'packages/store/resilience/external-write-guard.ts',
    classes: ['fallback-on-refusal', 'one-shot-auto-retry', 'guest-session-overwrite', 'auth-cookie-truncated'],
  },
];
