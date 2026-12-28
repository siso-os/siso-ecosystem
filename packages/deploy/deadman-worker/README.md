# Dead-Man Watcher Template (`delivery.core.ts`)

Pure, off-box outbox delivery planner for dead-man heartbeats and failover alerts.
Run the I/O shell on a separate host or serverless worker so primary outages cannot silence its own alarm.

## Invariants enforced by `delivery.core.ts`

1. **Independence fail-closed:** `evaluateDeadmanIndependence()` returns `independent: false` whenever `workerUrl`, signing key, `heartbeatTimeoutSec`, alert channel config, or explicit off-box placement (`sameHostAsPrimary: false`) is missing.
2. **Honors `Retry-After`:** `parseRetryAfterMs()` parses both delta-seconds and HTTP-date headers relative to injected `nowMs`, clamping to `[0, maxRetryAfterMs]` and falling back to exponential backoff on absent or malformed headers.
3. **Rejects HTTP 2xx `{ ok: false }`:** `isProviderBodyOk()` treats HTTP 2xx responses carrying `{ ok: false }` or truncated/malformed JSON objects as retryable failures instead of falsely marking an alert delivered.
4. **Drops removed recipients:** Outbox items addressed to recipients no longer in `activeRecipients` emit `{ kind: 'drop', reason: 'recipient-removed' }` and are never retried.
5. **Pure core:** Zero wall-clock reads, zero randomness, zero I/O. Pass `nowMs` explicitly from the runtime wrapper.

## Verification

```sh
TZ=UTC node --test packages/deploy/deadman-worker/delivery.test.ts
```

## Example deployment wiring

A thin host wrapper reads the outbox snapshot and active recipient list from durable storage, passes the current timestamp `nowMs`, calls `planOutboxDeliveries()`, performs HTTP sends for `kind: 'send'` / due retries, persists `nextAttemptAtMs` for `kind: 'retry'`, deletes `kind: 'drop'` and `kind: 'delivered'`, and escalates `kind: 'dead-letter'`.
