---
name: siso-research-scout
description: Scout the people graph, GitHub, arXiv and lab engineering blogs for tools and papers that cut one of the 10 ledger bottlenecks, score each finding against that bottleneck's physical floor and the 23 failed experiments, and write PR-ready entries to packages/radar/candidates.json with a benchmark command. Use for any research sweep, "what's new in X", or before adopting a tool.
reviewBy: "2027-03-09"
disable-model-invocation: true
---

# siso-research-scout

Start with the problem in the request. Keep one candidate per falsifiable change. Before searching, check the
queue, the knowledge base and the canonical ideas ledger. Extend an existing trial if it already asks this question.

## Setup

```sh
FLEET="${FLEET:-$PWD}"
npm run --silent radar -- --queue
npm run kb -- query "${TOPIC:?capability or repository}" --vault "${SISO_VAULT:?vault directory}"
node -e 'const s=require(process.argv[1]);for(const b of s.bottlenecks)console.log(b.id,b.name,"floor:",b.floor)' "$FLEET/corpus/SOURCES.json"
node -e 'const p=require(process.argv[1]);for(const x of p.people)console.log(x.id,x.handles.x??"-",x.handles.github??"-",x.bottlenecks.join(","))' "$FLEET/corpus/PEOPLE-GRAPH.json"
```

## 1. Pick one bottleneck per sweep

Name it (B01-B10) and its floor before searching. One bottleneck, one budget: 20 tool calls, 1 hour.

## 2. Search recipe (run in this order, stop at budget)

| Source | Query shape | Keep only |
|---|---|---|
| People graph (X) | `from:<handle> <bottleneck keyword> since:<90 days ago>` for each person tagged with the bottleneck | posts with a repo, paper or number |
| GitHub | `gh search repos "<keyword>" --sort stars --updated ">$(date -d '-180 days' +%F)" --limit 20` | a release in 180 days, a license, a benchmark in the README |
| GitHub (people) | `gh api "users/<github>/repos?sort=pushed&per_page=10" --jq '.[].full_name'` | repos pushed in 90 days |
| arXiv | `curl -s "http://export.arxiv.org/api/query?search_query=all:%22<phrase>%22&sortBy=submittedDate&max_results=10"` | papers with a measured result on real code |
| Lab blogs | the `labs[].url` list in `SOURCES.json` (SpaceX/xAI, Anthropic, OpenAI, DeepMind, Meta, AWS, TigerBeetle, Vercel, Stripe, Ramp, Cursor) | posts with a number, a repo or a method we can run |

Verify a handle before quoting a person: every `handleVerified: false` entry in the graph was entered from
memory. Open the profile, then set it `true` with the date in the same PR.

## 3. Score (each 0-3, record all four)

| Axis | 0 | 3 |
|---|---|---|
| `gap` | no claim on our floor | claims to reach the bottleneck's floor |
| `evidence` | 0 opinion or source not opened; 1 vendor number; 2 published command to reproduce | 3 measured by us on real code |
| `fit` | needs a paid hosted service or breaks license/residency walls | Node >= 22, Postgres 16, or standalone PROCESS CLI (`mise`/`brew`/`npm`/`uv`) |
| `reversibility` | one-way door (data, auth, money) | delete one file to undo |

Keep as `CANDIDATE` if total `>= 8` of 12 and `evidence >= 1`. Otherwise record it as `REJECT` with the reason in
`note`. The scores are triage and are not stored; the radar check enforces status, grade and a falsifier.

## 4. Check against failures before writing

```sh
node -e 'const s=require(process.argv[1]);for(const f of s.failedExperiments)console.log(f.id,f.title)' "$FLEET/corpus/SOURCES.json"
```

If the candidate is a version of a failed experiment (for example a Rust `tsc` is F19, an unbounded
council is F10, a shared cache with write keys in check jobs is F05), name the F-id in `note` and say what
is different this time. No difference = reject.

## 5. Hand off one testable change

For a GitHub idea, record the specific behavior worth borrowing. Pick the smallest useful level
(`pattern`, `test`, `gate`, `package` or `tool`). Read the license at the exact upstream commit.
Follow siso-reuse-intake before taking code. Name the Bedrock file that would change and the current baseline.

Prepare a temporary `scratch/trial.json` containing only `repo` and `trial` like this existing pilot.

```json
{
  "repo": "https://github.com/github/scientist",
  "trial": {
    "level": "pattern", "revision": "2cd5c16210a4f4c938f48395b2860ebe0ccf56e7", "license": "MIT",
    "target": "packages/truth/lib/rewrite-parity.ts", "stage": "gold-suites",
    "baseline": "alert per mismatched row", "metric": "duplicate alerts for one bug", "scope": "pilot"
  }
}
```

Use the original problem and desired outcome as the claim. State the observable failure in the falsifier.
The category is a stack dimension. Optional `--bottleneck` takes an ID from `packages/radar/floors.json`,
such as `lint`. B01 through B10 are research topics.

```sh
npm run kb -- propose --id "$ID" --title "$TITLE" --claim "$INTENT" --falsifier "$FAILURE" \
  --category "$DIMENSION" --trial scratch/trial.json --vault "$SISO_VAULT"
```

Pair the row with one local test in `packages/radar/test/<id>.test.ts`. Follow siso-benchmark-promoter.
Keep drafts in scratch until the target and comparison exist. Return the ID, replay command, measured outcome
and remaining decision. Leave no separate research digest. Keep failed experiments discoverable.
