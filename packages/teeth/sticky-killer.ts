// Hints never establish survival. Only an isolated TAP failure of the same baseline-green test can short-circuit.
interface Outcome { readonly code: number | null; readonly timedOut: boolean; readonly tail: string; readonly ms: number; readonly failure?: string }
type Probe = (args: readonly string[]) => Promise<Outcome>
const failed = (r: Outcome): string | undefined =>
  r.code === 1 && !r.timedOut ? r.failure ?? /^\s*not ok \d+ - (.+)$/m.exec(r.tail)?.[1] : undefined
const argsFor = (test: string, name: string): string[] =>
  [`--test-name-pattern=^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, '--', test]

export function stickyKiller(baseline: Probe) {
  const rings = new Map<string, string[]>(), checks = new Map<string, Promise<boolean>>()
  return async (file: string, test: string, probe: Probe): Promise<Outcome> => {
    const pair = `${file}\0${test}`, ring = rings.get(pair) ?? []
    let elapsed = 0
    const remember = (name: string): void => {
      const last = rings.get(pair) ?? []
      rings.set(pair, [name, ...last.filter((n) => n !== name)].slice(0, 2))
    }
    const attempt = async (index: number): Promise<Outcome> => {
      const name = ring[index]
      if (name === undefined) {
        const full = await probe([test]), killer = failed(full)
        if (killer) remember(killer)
        return { ...full, ms: elapsed + full.ms }
      }
      const args = argsFor(test, name), key = `${test}\0${name}`
      let green = checks.get(key)
      if (!green) {
        green = baseline(args).then((r) => r.code === 0 && !r.timedOut
          && r.tail.split('\n').some((line) => line.trim().replace(/^ok \d+ - /, '') === name && /^\s*ok \d+ - /.test(line)))
        checks.set(key, green)
      }
      if (await green) {
        const hit = await probe(args)
        elapsed += hit.ms
        if (failed(hit) === name) { remember(name); return { ...hit, ms: elapsed } }
      }
      return attempt(index + 1)
    }
    return attempt(0)
  }
}
