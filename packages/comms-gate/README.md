# comms-gate: deliverability, receipts, human send-wall, support SLA, and meeting governance

Deterministic offline checks for outbound communications, support queues, and recorded meetings. No network calls, models, or provider credentials required.

```
node bin/siso.ts comms mail-auth --config mail.json [--json]
node bin/siso.ts comms receipts  --config receipts.json [--now 2026-12-29T12:00:00Z] [--json]
node bin/siso.ts comms send-wall --config outbound.json [--json]
node bin/siso.ts comms support   --config support.json [--now 2026-12-29T12:00:00Z] [--json]
node bin/siso.ts comms meetings  --config meetings.json [--now 2026-12-29T12:00:00Z] [--json]
node bin/siso.ts comms all       --config comms.json [--now 2026-12-29T12:00:00Z] [--json]
```

Exit `0` is clean, `1` has findings, `2` is bad usage or unreadable config. `--json` prints `siso.comms-gate/1`
(or `siso.comms-support-meeting/1` for `support` and `meetings`).

## Gates

- **`mail-auth-check.ts`**: Validates SPF (`+all`, `?all`, deprecated `ptr`, parked domain rules, cycles, and RFC 7208 >10 DNS lookup chains),
  DKIM (`< 2048`-bit RSA keys, weak SHA-1 algorithms, missing public keys), DMARC (`p=none` or `pct < 100` on transactional/parked domains,
  missing `rua=`), RFC 8058 one-click `List-Unsubscribe` + `List-Unsubscribe-Post` on bulk/marketing mail, plus optional MTA-STS and BIMI checks.
- **`receipt-reconciler.ts`**: Audits multi-channel delivery logs (`email`, `whatsapp`, `zalo`, `sms`, `webhook`) and fails closed on silent
  drops (`sent`/`delivered` with empty `providerMessageId`), missing `ackedAtMs`, unacknowledged sends past criticality SLA, failed/bounced
  transactional/critical messages without dead-letter capture, per-message/window retry storms, and channel SPOF (`< 2` healthy critical channels).
- **`human-send-wall.ts`**: Blocks autonomous external/first-contact sends without explicit human `approvedBy` + `approvalToken`, enforces
  canonical UTC timestamps and client-local quiet hours via IANA timezones, rejects secret, cross-tenant brand, tenant ID, or PII leaks,
  and runs outbound link-safety checks on external messages.
- **`link-safety.ts`**: Pure guard refusing sign-in/magic-link URLs, credential/token query/fragment/userinfo parameters (without echoing secret
  values), and internal/private host URLs (localhost, RFC1918, tailnet/CGNAT, link-local, internal staging) in outbound client messages.
- **`support-meeting-gate.ts`**: Audits support ticket queues for first-response/resolution SLA breaches, silent orphaned tickets (no owner or
  stale past escalation threshold), priority misrouting, and `>= 3` reopen loops without root-cause escalation; and enforces meeting/call
  recording & transcript consent proof (all-party / jurisdiction-aware, failing closed on missing or post-start consent), raw recording TTL
  retention caps, and post-meeting action item accountability (owner + due date + linked ticket/receipt).

## Test

`TZ=UTC node --test packages/comms-gate/*.test.ts` runs clean and planted-fault cases across every rule and CLI verb.
