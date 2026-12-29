# compliance-os: data residency, erasure, consent and schema-vs-PII inventory, checked

Four checks on what your schemas, code and config do with personal data. They run in milliseconds, need no network, model or
account, and give the same answer every time. They find engineering gaps. They are not legal advice.

```
node bin/siso.ts compliance sovereignty --config residency.json --dir src
node bin/siso.ts compliance erasure --config erasure.json   --dir .
node bin/siso.ts compliance consent --config consent.json   --dir src
node bin/siso.ts compliance schema-pii --config pii-inventory.json --dir db
```

Exit 0 is clean, 1 has findings, 2 is bad usage. `--json` prints `siso.compliance/1`. Each finding has a rule, a place, what is
wrong and how to fix it. A config with a typo, or one that would check nothing, is itself a finding.

In code: `import { auditSovereignty, checkErasure, auditConsent, auditSchemaPiiInventory } from '../compliance-os/index.ts'`.

## sovereignty

```json
{
  "profile": "gdpr", "homeRegions": ["eu-west"], "localHosts": ["*.lan.example"],
  "resources": [{ "name": "payroll_runs", "kind": "table", "tags": ["payroll"] }, { "name": "customers", "kind": "table", "tags": ["pii"] }],
  "destinations": [{ "host": "mail.example", "kind": "processor", "region": "eu-west" }],
  "flows": [{ "from": "customers", "to": "https://mail.example/send" }]
}
```

| profile | stays on local hosts | other personal data may leave |
| --- | --- | --- |
| `gdpr` | sovereign, payroll, staff | to a declared processor in a home region, or elsewhere with `adequacy`, `standard-clauses` or `binding-rules` |
| `pdpl` | sovereign, payroll, staff | the same, with `transfer-assessment` or `regulator-approval` |
| `national` | sovereign, pii, payroll, staff | never |

Analytics hosts and undeclared hosts are always refused. Loopback is local; any other host, a private address included, is
local only once you list it. With `--dir`, a file that names a marked table or endpoint may not reach a refused host, and an
address put together at run time is refused because it cannot be read.

## erasure

Each store says how one person's data leaves it: `delete`, `tombstone` (which must clear every personal field) or
`crypto-shred` (a key per person, kept in another store, and out of long-lived backups). A log or backup may expire instead, inside
`deadlineDays`. With `--dir`, a table in your SQL that looks personal and is not declared is a finding, and each handler,
named as `path#function`, must exist and touch its own store. `proveErasure` checks one finished run by its row counts.

## consent

Name the functions that send (`sinks`), the ones that read consent now (`liveChecks`, or `assertions` when they throw) and the ones
that put work off (`deferrals`). Each send needs a live check in the same function that really stops it. It catches a check made when
the work was queued, a saved flag, an answer nobody uses, a missing `await`, a sleep after the check, and one check for a whole loop.
`verifyConsentTrace` replays a real run in time order.

## What it cannot see

The source checks read one file at a time. Marked data handed to another file, a send behind a renamed function, or a table name built
at run time is not followed: declare it as a flow, or name the function. Passing means no known gap was found, not that none exists.

## Test

`node --test packages/compliance-os/planted-bugs.test.ts` runs each check on clean input and on planted bugs.
