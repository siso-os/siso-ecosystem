// Familiar v1 CLI surface: usage text and the closed flag grammar. An unknown flag is refused.
export const USAGE = `usage: siso-familiar init <repo> [--author-instance <id> --author-model <m> --author-vendor <v>] [--judge-instance <id> --judge-model \
<m> --judge-vendor <v>] [--force]
       siso-familiar preflight <repo> [--lane-used-pct <n>] [--open-prs <n>] [--allow-local-head] [--allow-deflation-only] [--idempotent-scratch] \
[--scratch-base <dir> --run-id <id> --worker-id <id>] [--json]
       siso-familiar radar <repo> [--min-emv <n>] [--no-verify-probe] [--no-gh] [--json]
       siso-familiar snapshot <repo> --out <snapshot.json>
       siso-familiar guard-check <repo> --snapshot <snapshot.json> [--changed <rel> ...] [--author <v> --judge <v>] [--receipt <file>] [--json]
       siso-familiar exec <repo> --snapshot <snapshot.json> --scratch <dir> [--allow-net] [--allow-host-fallback] [--json] -- <cmd...>
       siso-familiar ship-pr <worktree> --repo <mainRepo> --run-id <id> --meta <meta.json> [--draft] [--kind <work|tithe>] [--label <l> ...] [--tokens <n>] \
[--json]
       siso-familiar sync-outcomes <repo> [--json]
       siso-familiar echo <repo> --spell <id> [--severity <normal|scar>] (--exit-code <1..255> | --trace-sha <hex64> | --metric-delta <n>)
       siso-familiar trace <repo> --run <id> --step <name> --tool <t> --side-effect <none|reversible|irreversible> --exit <n> [--duration-ms <n>]
       siso-familiar cantrips <repo> [--min-runs <n>] [--json]
       siso-familiar tithe-check <repo> --tokens <n> [--spell <id>] [--record-wake] [--json]
       siso-familiar record-spend <repo> --cycle <id> --kind <work|tithe> --tokens <n> [--self-pr]
       siso-familiar record-outcome <repo> --pr <url> --category <cat> --dir <d> --outcome <merged|closed>
       siso-familiar vaccine-check <vaccine.json> [--json]
       siso-familiar install-workflow --repo <path> [--out <~/.t3/workflows/familiar.ts>] [--environment <id>] [--scratch-base <dir>] [--dry-run]`

const VALUE_FLAGS = new Set([
  '--author-instance', '--author-model', '--author-vendor', '--judge-instance', '--judge-model', '--judge-vendor',
  '--lane-used-pct', '--open-prs', '--scratch-base', '--run-id', '--worker-id', '--min-emv', '--out', '--snapshot',
  '--changed', '--author', '--judge', '--receipt', '--scratch', '--run', '--step', '--tool', '--side-effect', '--exit',
  '--duration-ms', '--min-runs', '--tokens', '--spell', '--cycle', '--kind', '--pr', '--category', '--dir', '--outcome',
  '--repo', '--environment', '--nightly-at', '--tithe-at', '--severity', '--exit-code', '--trace-sha', '--metric-delta',
  '--meta', '--label',
])
const BOOL_FLAGS = new Set([
  '--force', '--allow-local-head', '--allow-deflation-only', '--idempotent-scratch', '--no-verify-probe', '--no-gh',
  '--draft', '--json', '--allow-net', '--allow-host-fallback', '--self-pr', '--record-wake', '--dry-run', '--help', '-h',
])

export function parse(argv: string[]): { pos: string[]; flags: Map<string, string[]>; restCmd: string[] } | string {
  const pos: string[] = [], flags = new Map<string, string[]>(), restCmd: string[] = []
  let afterDash = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (afterDash) { restCmd.push(a); continue }
    if (a === '--') { afterDash = true; continue }
    if (VALUE_FLAGS.has(a)) {
      const v = argv[++i]
      if (v === undefined) return `${a} needs a value`
      flags.set(a, [...(flags.get(a) ?? []), v])
    } else if (BOOL_FLAGS.has(a)) flags.set(a, ['true'])
    else if (a.startsWith('-')) return `unknown argument: ${a}`
    else pos.push(a)
  }
  return { pos, flags, restCmd }
}

export const one = (f: Map<string, string[]>, k: string) => f.get(k)?.at(-1)
export const many = (f: Map<string, string[]>, k: string) => f.get(k) ?? []
export const has = (f: Map<string, string[]>, k: string) => f.has(k)
