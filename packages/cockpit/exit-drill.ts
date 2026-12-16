// Sovereignty exit drill: could the client run this cockpit tomorrow if the agency vanished tonight? Fail closed: any
// doubt is a FAIL, and a thrown error is a FAIL. Checks the rendered files for agency fingerprints, then re-renders
// from the client's own roles.json with the network trapped and demands byte-identical output.
import { findSecrets, parseJson } from '../contract/contract.api.ts';
import { RENDERED_NAMES, parseRoles, renderCockpit, type RenderedFiles } from './cockpit.ts';

export type DrillCheck = { name: string; ok: boolean; detail: string }
export type DrillResult = { pass: boolean; sisoRuntimeDeps: number; checks: DrillCheck[]; failures: string[] }

const FINGERPRINTS: Array<{ name: string; re: RegExp }> = [
  { name: 'agency-brand', re: /siso/i }, // domains, orgs, repos, packages, hosts: every spelling carries the brand
  { name: 'personal-path', re: /(?:\/home\/|\/Users\/|[A-Za-z]:\\Users\\|~\/)/ },
  { name: 'cloudflare-account-id', re: /\b[0-9a-f]{32}\b/ },
  { name: 'agency-edge-host', re: /\b[a-z0-9-]+\.(?:workers|pages)\.dev\b/i },
]
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi

function hostPath(url: string): { host: string; path: string } {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)([^?#]*)/i.exec(url)
  return { host: (m?.[1] ?? '').toLowerCase(), path: m?.[2] ?? '' }
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@(?!localhost\.invalid\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
function scanFile(name: string, text: string, orgRepo: string | undefined): string[] {
  const hits: string[] = [];
  for (const { name: rule, re } of FINGERPRINTS) if (re.test(text)) hits.push(`${name}: ${rule}`);
  for (const s of findSecrets(text)) hits.push(`${name}: raw-secret/${s.id}`);
  if (EMAIL_RE.test(text)) hits.push(`${name}: raw-email`);
  for (const url of text.match(URL_RE) ?? []) {
    const { host, path } = hostPath(url);
    const own = orgRepo !== undefined && host === 'github.com' && path.startsWith(`/${orgRepo}/`);
    if (!own) hits.push(`${name}: runtime-endpoint outside the client's own repo (${host || 'unparsed'})`);
  }
  return hits;
}

/** The lock's own claim about agency runtime dependencies; anything other than the number 0 is a failure. */
function lockedDeps(text: string): number {
  try {
    const v: unknown = parseJson(text);
    const n = typeof v === 'object' && v !== null && 'agencyRuntimeDeps' in v ? v.agencyRuntimeDeps : undefined
    return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : 1
  } catch { return 1 }
}

function reRender(rolesText: string, files: RenderedFiles): DrillCheck[] {
  const parsed = parseRoles(rolesText)
  if (!parsed.ok) return [{ name: 'rerender-offline', ok: false, detail: `roles.json is invalid: ${parsed.errors.join('; ')}` }]
  const netKey = 'fetch'
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, netKey)
  let calls = 0
  Object.defineProperty(globalThis, netKey, {
    configurable: true, writable: true,
    value: () => { calls += 1; return Promise.reject(new Error('network is trapped during the exit drill')) },
  })
  let first: RenderedFiles, second: RenderedFiles
  try { first = renderCockpit(parsed.roles); second = renderCockpit(parsed.roles) } finally {
    if (origDesc) Object.defineProperty(globalThis, netKey, origDesc)
  }
  const drift = [...new Set([...Object.keys(first), ...Object.keys(files)])].filter((n) => first[n] !== files[n])
  return [
    { name: 'rerender-offline', ok: calls === 0, detail: calls === 0 ? 'no network call during render' : `${calls} network call(s) attempted` },
    { name: 'rerender-deterministic', ok: RENDERED_NAMES.every((n) => first[n] === second[n]), detail: 'two renders compared' },
    {
      name: 'rerender-byte-identical', ok: drift.length === 0,
      detail: drift.length === 0 ? 'rendered files match roles.json exactly' : `differs from roles.json: ${drift.join(', ')}`,
    },
  ]
}

/** `rolesText` is the client's roles.json. Without it reproducibility cannot be proven, so the drill fails. */
export function runExitDrill(files: RenderedFiles, rolesText?: string): DrillResult {
  const checks: DrillCheck[] = []
  let sisoRuntimeDeps = 1
  try {
    const names = Object.keys(files).toSorted()
    const shape = names.join(',') === [...RENDERED_NAMES].toSorted().join(',')
    const shapeDetail = shape
      ? `${names.length} files`
      : `expected ${RENDERED_NAMES.join(', ')}; got ${names.join(', ') || 'nothing'}`
    checks.push({ name: 'file-set', ok: shape, detail: shapeDetail })
    const parsed = rolesText === undefined ? undefined : parseRoles(rolesText)
    const orgRepo = parsed?.ok ? parsed.roles.orgRepo : undefined
    const hits = names.flatMap((n) => scanFile(n, files[n] ?? '', orgRepo))
    const refDetail = hits.length === 0
      ? 'no agency brand, host, account, personal path, secret or foreign URL'
      : hits.join('; ')
    checks.push({ name: 'no-agency-references', ok: hits.length === 0, detail: refDetail })
    const deps = lockedDeps(files['upstream.lock'] ?? '')
    sisoRuntimeDeps = deps + hits.length
    checks.push({ name: 'sisoRuntimeDeps', ok: sisoRuntimeDeps === 0, detail: `${sisoRuntimeDeps} agency runtime dependencies` })
    const offlineChecks = rolesText === undefined
      ? [{ name: 'rerender-offline', ok: false, detail: 'no roles.json supplied; cannot prove the cockpit re-renders without the agency' }]
      : reRender(rolesText, files)
    checks.push(...offlineChecks)
  } catch (e) {
    checks.push({ name: 'drill-error', ok: false, detail: e instanceof Error ? e.message : 'unknown error' })
  }
  const failures = checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`)
  return { pass: failures.length === 0, sisoRuntimeDeps, checks, failures }
}
