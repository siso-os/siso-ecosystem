// license-deny: the license and dead-package traps the industry-gold audit (IG-01..IG-10, 71 trap rows) found, as data,
// plus the manifest reader that finds them. siso-oss-check runs it on every publish check: a manifest that pulls a deny
// row in blocks publishing (exit 1); `note` rows print and pass. Matchers are `<ecosystem>:<id>` globs (`*` = any run):
// npm (package.json, package-lock.json), docker (FROM, image:), action (workflow uses:), go (go.mod), pip (requirements),
// git (a workflow clone). A CLI that is only invoked (GPL testssl.sh, shellcheck) is fine and is not listed. Pure: no I/O.
import { isRecord, parseJson } from '../contract/contract.api.ts'

/** The finding siso-oss-check reports (its `license` rule). */
export interface LicenseFinding { readonly rule: 'license'; readonly where: string; readonly line: number; readonly hint: string }
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export type LicenseKind = 'agpl' | 'source-available' | 'non-commercial' | 'custom' | 'no-license' | 'archived'
export interface LicenseTrap {
  readonly id: string; readonly license: string; readonly kind: LicenseKind; readonly severity: 'deny' | 'note'; readonly match: readonly string[]
}
const T = (id: string, license: string, kind: LicenseKind, match: readonly string[], severity: 'deny' | 'note' = 'deny'): LicenseTrap =>
  ({ id, license, kind, severity, match })
export const LICENSE_TRAPS: readonly LicenseTrap[] = [
  T('grafana', 'AGPL-3.0', 'agpl', ['docker:grafana/grafana*', 'go:github.com/grafana/grafana']),
  T('loki', 'AGPL-3.0', 'agpl', ['docker:grafana/loki*', 'go:github.com/grafana/loki*']),
  T('pyroscope', 'AGPL-3.0', 'agpl', ['docker:grafana/pyroscope*', 'go:github.com/grafana/pyroscope']),
  T('tempo', 'AGPL-3.0', 'agpl', ['docker:grafana/tempo*', 'go:github.com/grafana/tempo']),
  T('mimir', 'AGPL-3.0', 'agpl', ['docker:grafana/mimir*', 'go:github.com/grafana/mimir']),
  T('k6', 'AGPL-3.0', 'agpl', ['docker:grafana/k6*', 'go:go.k6.io/k6*', 'action:grafana/k6-action', 'action:grafana/run-k6-action']),
  T('xk6-disruptor', 'AGPL-3.0, archived', 'agpl', ['go:github.com/grafana/xk6-disruptor*', 'docker:grafana/xk6-disruptor*']),
  T('trufflehog', 'AGPL-3.0', 'agpl', ['docker:trufflesecurity/trufflehog*', 'action:trufflesecurity/trufflehog', 'go:github.com/trufflesecurity/trufflehog*']),
  T('unleash', 'AGPL-3.0', 'agpl', ['npm:unleash-server', 'docker:unleashorg/unleash-server*']),
  T('skyvern', 'AGPL-3.0', 'agpl', ['pip:skyvern', 'docker:skyvern/*', 'git:skyvern-ai/skyvern']),
  T('openstatus', 'AGPL-3.0', 'agpl', ['docker:ghcr.io/openstatushq/*', 'git:openstatushq/openstatus']),
  T('openobserve', 'AGPL-3.0', 'agpl', ['docker:openobserve/openobserve*', 'docker:public.ecr.aws/zinclabs/openobserve*']),
  T('uptrace', 'AGPL-3.0', 'agpl', ['docker:uptrace/uptrace*']),
  T('zabbix', 'AGPL-3.0', 'agpl', ['docker:zabbix/*']),
  T('monit', 'AGPL-3.0', 'agpl', ['docker:*/monit']),
  T('ovenmediaengine', 'AGPL-3.0', 'agpl', ['docker:airensoft/ovenmediaengine*']),
  T('openapi-fuzzer', 'AGPL-3.0', 'agpl', ['git:matusf/openapi-fuzzer', 'docker:*/openapi-fuzzer*']),
  T('grpc-mesh-shadow', 'AGPL-3.0', 'agpl', ['git:*/grpc-mesh-shadow', 'go:*/grpc-mesh-shadow']),
  T('possession', 'AGPL-3.0', 'agpl', ['git:*/possession', 'pip:possession']),
  T('trailofbits-semgrep-rules', 'AGPL-3.0', 'agpl', ['git:trailofbits/semgrep-rules']),
  T('aikido-safe-chain', 'AGPL-3.0 + commercial', 'agpl', ['npm:@aikidosec/safe-chain']),
  T('socket-sfw', 'PolyForm-Shield-1.0.0', 'source-available', ['npm:sfw']),
  T('sentry-self-hosted', 'FSL-1.1-Apache-2.0', 'source-available',
    ['docker:getsentry/sentry*', 'docker:getsentry/self-hosted*', 'pip:sentry', 'git:getsentry/self-hosted']),
  T('flipt-v2', 'FCL-1.0-MIT (Fair Core)', 'source-available', ['go:go.flipt.io/flipt/v2*', 'docker:flipt/flipt:v2*', 'docker:ghcr.io/flipt-io/flipt:v2*']),
  T('bugsink', 'PolyForm-Shield-1.0.0', 'source-available', ['docker:bugsink/bugsink*', 'pip:bugsink']),
  T('webpagetest', 'PolyForm-Shield-1.0.0', 'source-available', ['docker:webpagetest/server*', 'docker:webpagetest/agent*']),
  T('immudb', 'BUSL-1.1', 'source-available', ['docker:codenotary/immudb*', 'go:github.com/codenotary/immudb*']),
  T('vault', 'BUSL-1.1', 'source-available', ['docker:hashicorp/vault*', 'go:github.com/hashicorp/vault']),
  T('consul', 'BUSL-1.1', 'source-available', ['docker:hashicorp/consul*', 'go:github.com/hashicorp/consul']),
  T('nomad', 'BUSL-1.1', 'source-available', ['docker:hashicorp/nomad*', 'go:github.com/hashicorp/nomad']),
  T('terraform', 'BUSL-1.1', 'source-available', ['docker:hashicorp/terraform*', 'go:github.com/hashicorp/terraform']),
  T('diffy', 'CC-BY-NC-ND-4.0', 'non-commercial', ['docker:diffy/diffy*', 'git:opendiffy/diffy']),
  T('react-doctor', 'Modified MIT (no AI or paid-service use)', 'custom', ['npm:react-doctor']),
  T('beads-viewer', 'MIT with an AI-vendor rider', 'custom', ['go:*/beads_viewer*', 'git:*/beads_viewer']),
  T('semgrep-rules', 'Semgrep Rules License v1.0', 'custom', ['git:semgrep/semgrep-rules', 'git:returntocorp/semgrep-rules']),
  T('gitleaks-action', 'proprietary EULA', 'custom', ['action:gitleaks/gitleaks-action', 'action:zricethezav/gitleaks-action']),
  T('purplellama', 'Llama community license', 'custom', ['git:meta-llama/purplellama', 'pip:cyberseceval']),
  T('goreplay', 'LGPL-3.0 + commercial _pro files', 'custom', ['go:github.com/buger/goreplay*', 'docker:buger/goreplay*']),
  T('schemathesis-action', 'no license file', 'no-license', ['action:schemathesis/action']),
  T('bombadil-action', 'no license file', 'no-license', ['action:*/bombadil-action']),
  T('slsa-verifier', 'Apache-2.0, archived', 'archived', ['action:slsa-framework/slsa-verifier*', 'go:github.com/slsa-framework/slsa-verifier*']),
  T('slsa-github-generator', 'Apache-2.0, archived', 'archived', ['action:slsa-framework/slsa-github-generator*']),
  T('optic', 'MIT, archived', 'archived', ['npm:@useoptic/optic', 'npm:@useoptic/*', 'docker:useoptic/optic*']),
  T('evalite', 'MIT, archived', 'archived', ['npm:evalite']),
  T('noseyparker', 'Apache-2.0, archived', 'archived', ['docker:ghcr.io/praetorian-inc/noseyparker*']),
  T('tfsec', 'MIT, folded into trivy', 'archived', ['docker:aquasec/tfsec*', 'action:aquasecurity/tfsec-action']),
  T('tsgo-preview', 'Apache-2.0, preview repo archived 2026-08-31: move to typescript@7', 'archived', ['npm:@typescript/native-preview'], 'note'),
]
/** SPDX ids that are never publishable as a dependency: network copyleft, source-available, non-commercial. */
export const DENIED_SPDX = /\b(?:AGPL|SSPL|BUSL|BSL-1\.1|FSL-|FCL-|Elastic-2\.0|PolyForm|CC-BY-NC|CC-BY-ND|Commons-Clause)/i
const globRe = (g: string): RegExp => new RegExp(`^${g.split('*').map(escapeRe).join('.*')}$`, 'i')
const TRAP_RES = LICENSE_TRAPS.map((t) => ({ t, res: t.match.map(globRe) }))
export const licenseTrapFor = (dep: string): LicenseTrap | null => TRAP_RES.find(({ res }) => res.some((r) => r.test(dep)))?.t ?? null

const MANIFEST = /(?:^|\/)(?:package(?:-lock)?\.json|go\.mod|requirements[^/]*\.txt|[^/]*Dockerfile[^/]*|[^/]*\.dockerfile|[^/]*\.ya?ml)$/
export const isManifest = (path: string): boolean => MANIFEST.test(path)
const dockerRef = (ref: string): string[] => {
  const r = ref.replace(/^docker:\/\//, '').replace(/@sha256:[0-9a-f]+$/, '').replace(/^(?:docker\.io\/)?(?:library\/)?/, '').toLowerCase()
  const name = r.replace(/:[^/:]+$/, '')
  return [...new Set([`docker:${name}`, `docker:${r}`])]
}
/** `<ecosystem>:<id>` for every dependency a manifest declares, with the license a lockfile records for it. */
export function manifestDeps(path: string, text: string): { dep: string; license?: string }[] {
  const base = path.split('/').at(-1) ?? path
  const out: { dep: string; license?: string }[] = []
  if (base === 'package.json' || base === 'package-lock.json') {
    let j: unknown
    try { j = parseJson(text) } catch { return out }
    if (!isRecord(j)) return out
    for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      if (base === 'package.json' && isRecord(j[k])) for (const n of Object.keys(j[k])) out.push({ dep: `npm:${n}` })
    }
    if (base === 'package-lock.json' && isRecord(j['packages'])) {
      for (const [key, v] of Object.entries(j['packages'])) {
        const n = key.split('node_modules/').at(-1) ?? ''
        if (key === '' || n === '' || !isRecord(v)) continue
        out.push(typeof v['license'] === 'string' ? { dep: `npm:${n}`, license: v['license'] } : { dep: `npm:${n}` })
      }
    }
  } else if (base === 'go.mod') {
    for (const m of text.matchAll(/^\s*(?:require\s+)?([a-z0-9.-]+\.[a-z]{2,}\/[^\s]+)\s+v\d/gim)) out.push({ dep: `go:${(m[1] ?? '').toLowerCase()}` })
  } else if (/^requirements[^/]*\.txt$/.test(base)) {
    for (const m of text.matchAll(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/gm)) out.push({ dep: `pip:${(m[1] ?? '').toLowerCase()}` })
  } else {
    const yaml = /\.ya?ml$/.test(base)
    for (const m of text.matchAll(yaml ? /^\s*(?:-\s*)?image:\s*["']?([^\s"'#]+)/gm : /^\s*FROM\s+(?:--platform=\S+\s+)?([^\s#]+)/gim)) {
      out.push(...dockerRef(m[1] ?? '').map((dep) => ({ dep })))
    }
    if (yaml) {
      for (const m of text.matchAll(/^\s*(?:-\s*)?uses:\s*["']?([^\s"'@#]+)/gm)) {
        const u = m[1] ?? ''
        if (u.startsWith('docker://')) out.push(...dockerRef(u).map((dep) => ({ dep })))
        else if (!u.startsWith('./')) out.push({ dep: `action:${u.split('/').slice(0, 2).join('/').toLowerCase()}` })
      }
      for (const m of text.matchAll(/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?(?=[\s"'/@#]|$)/gm)) out.push({ dep: `git:${(m[1] ?? '').toLowerCase()}` })
    }
  }
  return out
}

/** Deny-list and SPDX findings for every manifest; `note` rows come back as notes, never findings. */
export function licenseFindings(files: readonly { path: string; body: Buffer | null }[]): { findings: LicenseFinding[]; notes: string[]; manifests: number } {
  const findings: LicenseFinding[] = [], notes = new Set<string>()
  let manifests = 0
  for (const f of files) {
    if (f.body === null || !isManifest(f.path) || f.path.split('/').includes('node_modules')) continue
    const deps = manifestDeps(f.path, f.body.toString('utf8'))
    if (deps.length > 0) manifests++
    const seen = new Set<string>() // a docker ref matches as name and as name:tag: one finding per trap per manifest
    for (const d of deps) {
      const trap = licenseTrapFor(d.dep)
      if (trap !== null && seen.has(trap.id)) continue
      if (trap !== null) seen.add(trap.id)
      if (trap !== null && trap.severity === 'note') notes.add(`${f.path}: ${d.dep} is ${trap.license}`)
      else if (trap !== null) findings.push({ rule: 'license', where: f.path, line: 0, hint: `${d.dep} is ${trap.license} (${trap.kind}, trap ${trap.id})` })
      else if (d.license !== undefined && DENIED_SPDX.test(d.license)) {
        findings.push({ rule: 'license', where: f.path, line: 0, hint: `${d.dep} is ${d.license}` })
      }
    }
  }
  return { findings, notes: [...notes].toSorted(), manifests }
}

/** The CLI's license lines: what the deny-list read, then each note. */
export const licenseLines = (r: { readonly manifests: number; readonly notes: readonly string[] }): string[] =>
  [`  license: ${LICENSE_TRAPS.length} trap(s) + denied SPDX over ${r.manifests} manifest(s)`, ...r.notes.map((n) => `  note: ${n}`)]
