# Security OS

Reads a repo and says what is unsafe in it. No model, no network, no account, nothing to install: the code is lexed and followed by rules.

```sh
node bin/siso.ts security <folder>                         # the scorecard: exit 0 nothing found, 1 found, 2 cannot tell
node bin/siso.ts security <folder> --json                  # the same for a program (siso.security-scorecard/1)
node bin/siso.ts security <folder> --advisories osv.json --advisories kev.json --fail-at high
node bin/siso.ts security sbom <folder> > bom.json         # CycloneDX 1.5, the same bytes for the same lockfile
```

```ts
import { createTurn, runSecurityAudit } from './packages/security-os/index.ts';
const card = runSecurityAudit('.');     // card.ok, card.domains, card.findings
```

## The seven checks

| Check | Finds | How to be right |
|---|---|---|
| `unguarded-routes` | A route that changes or shows something private and asks nobody who they are | A guard on the route, its router or its mount, or a refusal in the handler. `// security-os: public-route` above it when anybody may call |
| `webhook-sig` | No signature check, one with `===`, one whose answer is ignored, no protection against repeats | The sender's own library, or `timingSafeEqual` and a time limit or `doOnce` |
| `security-headers` | `*` with credentials, session cookies without their flags, `unsafe-eval` or any host for scripts, pages anybody may frame | See the message of each finding |
| `prompt-taint-fence` | A model that reads strangers' text and private data and can act on it; one that writes what is run | Break one of the three, fence and gate it (`packages/llm-fence`), or ask a person |
| `sbom-sca` | A licence outside the permissive list, a package with a known or exploited hole | npm (v1 to v3) and pnpm (v5 to v9) lockfiles |
| `pii-erasure-wall` | Personal data in a log; a table of it that nothing erases | `retention_until`, `expires_at`, `-- security-os: retention 90d`, or a function such as `erasePerson` that names the table |
| `secret-hygiene` | A key with a default in the code, a check that passes without its key, one key for DEV and PROD | Refuse to start |

`createTurn` keeps the Rule of Two while an agent runs. Tell it what was read, ask it before every action:

```ts
const turn = createTurn(['sendEmail']);
turn.read('stranger', 'inbox'); turn.read('private', 'customers');
turn.act({ name: 'sendEmail', payload });          // { ok: false, why: 'needs-a-person', … }
turn.approve({ name: 'sendEmail', payload }, by);  // from a person's button; counts once, for exactly this
```

## The scorecard

Twelve areas. A control is `PASS` only when it looked at something and found nothing. `--` means there was nothing to look at. `??` means that
it did not run here: it needs a running site, a database or another tool, and the line says which file in Bedrock does it.

## What it does not see

- It follows names and imports, not types. Taint is followed inside one function; what goes through a queue or a database is not.
- Routes that are matched by hand (`if (url.pathname === '/x')`) are not read as routes, and neither are server actions or tRPC.
- A guard is judged by whether it refuses strangers. Whether it lets the right person at the right record is for a test of the running app.
- It believes the licence that a package gives itself. It fetches no advisories, and does not know how old your copy is.
- `deleted_at` does not count as erasure, because the data is still there.

## Proof

Bedrock's own 3,129 files take 1.0 to 1.2 seconds once the disk has them in memory, and 3.0 cold (29 December 2026, ten Apple M4 cores under load). A repo of 48,000
files takes most of a minute, nearly all of it reading.


`planted-bugs.test.ts` plants a bug for every rule in a program that is right: the right one gives nothing, the planted one gives exactly its rule.
`security-os.test.ts` holds the look-alikes that must stay quiet, and the numbers of CVSS, semver and OSV.

Ideas from others, no code taken: [Semgrep](https://github.com/semgrep/semgrep) (LGPL-2.1), [OSV-Scanner](https://github.com/google/osv-scanner) (Apache-2.0),
[CycloneDX](https://github.com/CycloneDX/specification) (Apache-2.0), [Agents Rule of Two](https://ai.meta.com/blog/practical-ai-agent-security/),
[the lethal trifecta](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/).
