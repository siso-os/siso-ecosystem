# Sovereign domain handover

Record the owner, rollback decision maker, window and evidence at every step.

1. During peak trading, introduce read-only front-office lookup, cash reconciliation and
   marketing reports. Keep one entry system until staff confirm parity and approve the switch.
   Agree one writer per external resource and field before connecting pipelines. Use scoped
   updates and reject full-tab :clear operations.
2. Terminate direct Let's Encrypt TLS at the primary edge. Verify chain and renewal. Build
   chat, invite, report and SSO links through one PUBLIC_HOST reader. Reject missing origins,
   bare paths, WEB_URL fallbacks and conflicting *_HOST_URL or *_PUBLIC_URL values before
   promotion. Test both messaging policies with owned domains and blocked authentication links.
3. Keep source profiles available through the final full import. Reconcile a final delta at
   the write boundary. Before any destructive clean start make two independently recoverable
   backups. Restore into isolated PostgreSQL, diff exact per-table counts against the same
   source snapshot and stop on any mismatch. Verify retention succeeds with four archives
   younger than 14 days. Under set -Eeuo pipefail a final false test in an AND list can
   return 1. Use an explicit branch and quoted paths, e.g.
   `if [ -n "$list" ]; then rm -f -- "${paths[@]}"; fi` with a validated path array.
4. Record clean_start atomically with the reset. Preserve old failures for audit. Count only
   failures strictly after the latest watermark toward the automatic import stop threshold.
   Verify a fresh failure still trips it. Reconcile balances and sign-ins before enabling writes.
5. Remove reverse SSH -R mappings from the bridge and confirm it reconnects before binding
   those ports natively. With ExitOnForwardFailure=yes one collision can take down the bridge.
   Test the new route, then use temporary 302 redirects for seven days on legacy browser paths.
   Migrate callback endpoints directly. Monitor errors, link origins and writes. On regression
   pause new writes, reconcile deltas and restore the last verified route with one writer.
6. Confirm new backup and recovery coverage. Disable retired recovery, self-heal and backup
   watchdog timers first. Stop legacy containers and prove they stay down through a watchdog
   interval. Retire redirects after overlap and sign-off. Retain restore evidence.

Run the exported businessVaccines with runVaccineSuite against observed integration results.
The registry checks guard presence. Fixture tests verify guard behavior. Require independent
target evidence before promotion, including 30 distinct killed financial mutants on real PostgreSQL.

## Full-testing pyramid

- **PR (<3m)** Run static checks, changed suites and regression fixtures. Reject missing tests.
- **Release (<6m)** Run the full suite including operations and vaccines. Migrate a populated database and verify preserved records and balances. Require a valid JSON verdict with exit zero, positive execution counts, no failures and every planned suite and workflow/viewport pair complete. Missing or malformed evidence blocks release.
- **Nightly** Restore a backup into isolation, boot the service and exercise a read and write. Crash after committing an outbox event but before delivery, restart and verify exactly one downstream effect.
