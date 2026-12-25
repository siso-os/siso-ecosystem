// The queue leaves out its measuring only where every change of the run was measured by its own pull request, on the content that lands.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { git, makeTmp, put } from '../../test-support/harness.ts'
import { standingMain, stoodIn } from './mutants.api.ts'

type Jobs = Readonly<Record<string, string>>
interface Hub { readonly heads: Record<number, string>; readonly runs: Record<string, readonly (readonly [number, string | null, Jobs])[]> }
const GREEN: Jobs = { fast: 'success', 'mutants (1/2)': 'success', 'mutants (2/2)': 'success', 'queue-mutants': 'skipped', certified: 'success' }
const DRAFT: Jobs = { fast: 'success', mutants: 'skipped', certified: 'success' }

const hub = (h: Hub, down = '') => async (path: string): Promise<string | null> => {
  if (down !== '' && path.includes(down)) return null
  const pull = Number(/^pulls\/(\d+)$/.exec(path)?.[1])
  const head = /[?&]head_sha=(\w+)/.exec(path)?.[1], run = Number(/^actions\/runs\/(\d+)\/jobs/.exec(path)?.[1])
  if (pull) return JSON.stringify({ head: { sha: h.heads[pull] } })
  if (head) return JSON.stringify({ workflow_runs: (h.runs[head] ?? []).map(([id, conclusion]) => ({ id, conclusion, head_sha: head })) })
  const jobs = Object.values(h.runs).flat().find(([id]) => id === run)?.[2] ?? {}
  return JSON.stringify({ jobs: Object.entries(jobs).map(([name, conclusion]) => ({ name, conclusion })) })
}
/** Main with one commit, and two pull requests queued one behind the other: #7 and, on top of it, #8. */
function queue(t: TestContext, title = 'The second (#8)', ahead = 'The first (#7)'): { repo: string; earlier: string; hub: Hub } {
  const repo = makeTmp(t, 'once'), run = (...a: string[]): string => git(repo, ...a).trim()
  const commit = (files: Record<string, string>, what: string): string => {
    put(repo, files); run('add', '-A'); run('commit', '-qm', what)
    return run('rev-parse', 'HEAD')
  }
  run('init', '-q', '-b', 'main', '.'); commit({ 'a.ts': 'a\n', 'b.ts': 'b\n' }, 'base')
  run('switch', '-qc', 'seven'); const seven = commit({ 'a.ts': 'a7\n' }, 'work')
  run('switch', '-qc', 'eight', 'main'); const earlier = commit({ 'b.ts': 'b0\n' }, 'work'), eight = commit({ 'b.ts': 'b8\n' }, 'more')
  run('switch', '-q', 'main'); commit({ 'a.ts': 'a7\n' }, ahead); commit({ 'b.ts': 'b8\n' }, title)
  return { repo, earlier, hub: { heads: { 7: seven, 8: eight }, runs: { [seven]: [[70, 'success', GREEN]], [eight]: [[80, 'success', GREEN]] } } }
}
const why = async (repo: string, h: Hub, down = ''): Promise<string> => {
  const said = await stoodIn(repo, 'HEAD~2', 'HEAD', hub(h, down))
  return typeof said === 'string' ? said : said.map((s) => `${s.number}:${s.run}`).join(' ')
}

test('two changes that their pull requests measured are not measured again, and the runs that stand for them are named', async (t) => {
  const { repo, hub: h } = queue(t), out: string[] = []
  assert.equal(await why(repo, h), '7:70 8:80')
  assert.equal(await standingMain(repo, 'HEAD~2', { out: (s) => out.push(s), err: () => {} }, hub(h)), 0)
  assert.match(out.join('\n'), /^measured=#7 at \w{8} by run 70, #8 at \w{8} by run 80$/)
  assert.equal(await stoodIn(repo, 'HEAD~2', 'HEAD', hub(h), false), 'the queue measures every change itself')
  // A run that was called off says nothing, and neither does the draft's before it.
  const eight = h.heads[8] ?? ''
  assert.equal(await why(repo, { ...h, runs: { ...h.runs, [eight]: [[82, 'cancelled', {}], [81, 'success', DRAFT], [80, 'success', GREEN]] } }), '7:70 8:80')
})

test('#308 of 24 Dec 2026: queued two seconds after it left its draft, whose green run had measured nothing', async (t) => {
  const { repo, hub: h } = queue(t), eight = h.heads[8] ?? ''
  const at = (...runs: Hub['runs'][string][number][]): Hub => ({ ...h, runs: { ...h.runs, [eight]: runs } })
  assert.match(await why(repo, at([81, null, {}], [80, 'success', DRAFT])), /^#8 at \w{8} was not measured/)
  assert.match(await why(repo, at([80, 'success', DRAFT])), /^#8 at \w{8} was not measured/)
})

test('whatever is missing, red, of another commit or not to be read is measured in the queue', async (t) => {
  const { repo, earlier, hub: h } = queue(t), eight = h.heads[8] ?? ''
  const jobs = (j: Jobs): Hub => ({ ...h, runs: { ...h.runs, [eight]: [[80, 'success', j]] } }), { 'mutants (2/2)': _lost, ...lost } = GREEN
  const cases: Readonly<Record<string, Hub>> = {
    'a share is missing': jobs(lost), 'a share is red': jobs({ ...GREEN, 'mutants (1/2)': 'failure' }), 'no share at all': jobs({ fast: 'success' }),
    'one share of two lists': jobs({ ...lost, 'mutants (2/3)': 'success' }), 'no run': { ...h, runs: { [h.heads[7] ?? '']: h.runs[h.heads[7] ?? ''] ?? [] } },
    'red after green': { ...h, runs: { ...h.runs, [eight]: [[81, 'failure', GREEN], [80, 'success', GREEN]] } },
    'green on an earlier head': { heads: { ...h.heads, 8: earlier }, runs: { ...h.runs, [earlier]: [[80, 'success', GREEN]] } },
  }
  for (const [name, broken] of Object.entries(cases)) assert.match(await why(repo, broken), /^(?:#8 at|no run of #8)/, name)
  for (const down of ['pulls/8', 'actions/workflows', 'actions/runs/80']) assert.doesNotMatch(await why(repo, h, down), /^7:/, down)
  const out: string[] = []
  assert.equal(await standingMain(repo, 'HEAD~2', { out: (s) => out.push(s), err: () => {} }, async () => 'not json'), 0)
  assert.deepEqual(out, ['measured='])
})

test('a change that stands behind a release is judged by the runs of both, and is not a release itself', async (t) => {
  const { repo, hub: h } = queue(t, undefined, '1.2.3: The first (#7)'), seven = h.heads[7] ?? ''
  assert.equal(await why(repo, h), '7:70 8:80')
  assert.match(await why(repo, { ...h, runs: { ...h.runs, [seven]: [[70, 'success', DRAFT]] } }), /^#7 at \w{8} was not measured/)
})

test('a release, and a commit that names no pull request, are measured in the queue', async (t) => {
  const release = queue(t, '1.2.3: The second (#8)'), nameless = queue(t, 'The second')
  assert.equal(await why(release.repo, release.hub), 'a release measures everything itself')
  assert.match(await why(nameless.repo, nameless.hub), /names no pull request$/)
})
