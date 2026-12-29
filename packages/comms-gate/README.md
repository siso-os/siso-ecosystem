# comms-gate: deliverability, receipts, and human send-wall

Deterministic offline checks for outbound communications. No network calls, models, or provider credentials required.

```
node bin/siso.ts comms mail-auth --config mail.json [--json]
node bin/siso.ts comms receipts  --config receipts.json [--now 2026-12-29T12:00:00Z] [--json]
node bin/siso.ts comms send-wall --config outbound.json [--json]
node bin/siso.ts comms all       --config comms.json [--now 2026-12-29T12:00:00Z] [--json]
```

Exit `0` is clean, `1` has findings, `2` is bad usage or unreadable config. `--json` prints `siso.comms-gate/1`.

## Gates

- **`mail-auth-check.ts`**: Validates SPF (`+all`, `?all`, deprecated `ptr`, parked domain rules, cycles, and RFC 7208 >10 DNS lookup chains),
  DKIM (`< 2048`-bit RSA keys, weak SHA-1 algorithms, missing public keys), DMARC (`p=none` or `pct < 100` on transactional/parked domains,
  missing `rua=`), RFC 8058 one-click `List-Unsubscribe` + `List-Unsubscribe-Post` on bulk/marketing mail, plus optional MTA-STS and BIMI checks.
- **`receipt-reconciler.ts`**: Audits multi-channel delivery logs (`email`, `whatsapp`, `zalo`, `sms`, `webhook`) and fails closed on silent
  drops (`sent`/`delivered` with empty `providerMessageId`), missing `ackedAtMs`, unacknowledged sends past criticality SLA, failed/bounced
  transactional/critical messages without dead-letter capture, per-message/window retry storms, and channel SPOF (`< 2` healthy critical channels).
- **`human-send-wall.ts`**: Blocks autonomous external/first-contact sends without explicit human `approvedBy` + `approvalToken`, enforces
  canonical UTC timestamps and client-local quiet hours via IANA timezones, and rejects secret, cross-tenant brand, tenant ID, or PII leaks.

## Test

`TZ=UTC node --test packages/comms-gate/planted-bugs.test.ts` runs clean and planted-fault cases across every rule and CLI verb.
