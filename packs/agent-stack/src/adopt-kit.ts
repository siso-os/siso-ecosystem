// Subprocess bridge to siso-ecosystem's bin/siso-kit.ts (init, sync, doctor --json).
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { type AdoptIssue, type KitLockState, type KitRole, type KitStep, type RunMode } from './adopt-agents.ts'
import { asRecord, numberOr, parseJson, stringOr } from './parse-json.ts'

function runKitCli(kitPath: string, args: string[]) {
  const res = spawnSync(process.execPath, [join(kitPath, 'bin', 'siso-kit.ts'), ...args], {
    env: { ...process.env, TZ: 'UTC' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000,
  })
  return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '', error: res.error?.message }
}

function parseDoctorJson(stdout: string) {
  try {
    const { ok, findings: rows } = asRecord(parseJson(stdout))
    if (typeof ok !== 'boolean' || !Array.isArray(rows)) return null
    const findings = rows.map((f) => {
      const r = asRecord(f)
      return {
        rule: stringOr(r['rule'], 'unknown'),
        file: stringOr(r['file'], ''),
        line: numberOr(r['line'], 0),
        message: stringOr(r['message'], String(f)),
      }
    })
    return { ok, findings }
  } catch {
    return null
  }
}

function kitHeadSha(kitPath: string): string | null {
  const res = spawnSync('git', ['-C', kitPath, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 })
  const sha = res.status === 0 ? res.stdout.trim() : ''
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null
}

const sameSkills = (a?: readonly string[], b?: readonly string[]) =>
  b === undefined || ((a ?? []).length === b.length && (a ?? []).every((s, i) => s === b[i]))

export function inspectKit(
  kitPath: string, target: string, mode: Exclude<RunMode, 'apply'>, lock: KitLockState,
  base: KitStep, opts: { name: string; role: KitRole; skills?: string[] | undefined },
): { step: KitStep; issues: AdoptIssue[] } {
  const issues: AdoptIssue[] = []
  if (mode === 'check') {
    if (!lock.present) {
      const msg = 'kit.lock is missing (Agent Kit not initialized)'
      issues.push({ step: 'kit', kind: 'missing', path: 'kit.lock', message: msg })
      return { step: { ...base, status: 'missing', detail: msg }, issues }
    }
    const doc = runKitCli(kitPath, ['doctor', target, '--json'])
    const parsed = parseDoctorJson(doc.stdout)
    if (doc.status === 0 && parsed?.ok) return { step: { ...base, status: 'ok', detail: 'siso-kit doctor clean' }, issues }
    if (parsed) {
      for (const f of parsed.findings) issues.push({ step: 'kit', kind: 'drift', path: f.file || 'kit.lock', message: `${f.rule}: ${f.message}` })
      if (!parsed.findings.length) issues.push({ step: 'kit', kind: 'drift', path: 'kit.lock', message: `siso-kit doctor exited ${doc.status}` })
      return { step: { ...base, status: 'drift', detail: `siso-kit doctor reported ${parsed.findings.length} finding(s)`, findings: parsed.findings }, issues }
    }
    const msg = doc.error ?? (doc.stderr.trim() || doc.stdout.trim() || `siso-kit doctor exited ${doc.status}`)
    issues.push({ step: 'kit', kind: 'error', path: 'kit.lock', message: msg })
    return { step: { ...base, status: 'error', detail: msg }, issues }
  }

  if (!lock.present) {
    const skillNote = opts.skills?.length ? ` --skills ${opts.skills.join(',')}` : ''
    return { step: { ...base, status: 'init', detail: `would run siso-kit init --name ${opts.name} --role ${opts.role}${skillNote}` }, issues }
  }
  const doc = runKitCli(kitPath, ['doctor', target, '--json'])
  const parsed = parseDoctorJson(doc.stdout)
  const head = kitHeadSha(kitPath)
  const refMatch = !head || !lock.bedrockRef || lock.bedrockRef === head
  const skillsMatch = sameSkills(lock.skills, opts.skills)
  if (doc.status === 0 && parsed?.ok && refMatch && skillsMatch) {
    return { step: { ...base, status: 'unchanged', detail: 'siso-kit already in sync and doctor clean' }, issues }
  }
  const reasons = [
    ...(refMatch ? [] : ['engine commit differs from kit.lock']),
    ...(skillsMatch ? [] : ['requested skills differ from kit.lock']),
    ...(doc.status === 0 && parsed?.ok ? [] : [`doctor reported ${parsed?.findings.length ?? 'unparsed'} finding(s)`]),
  ]
  return {
    step: { ...base, status: 'sync', detail: `would run siso-kit sync (${reasons.join('; ')})`,
      ...(parsed?.findings.length ? { findings: parsed.findings } : {}) },
    issues,
  }
}

export function applyKit(
  kitPath: string, target: string, lock: KitLockState, base: KitStep,
  opts: { name: string; role: KitRole; skills?: string[] | undefined; force?: boolean | undefined; noGit?: boolean | undefined },
): { step: KitStep; issues: AdoptIssue[] } {
  const issues: AdoptIssue[] = []
  const args = !lock.present
    ? ['init', target, '--name', opts.name, '--role', opts.role, ...(opts.skills?.length ? ['--skills', opts.skills.join(',')] : []),
      ...(opts.noGit ? ['--no-git'] : [])]
    : ['sync', target, ...(opts.skills?.length ? ['--skills', opts.skills.join(',')] : []), ...(opts.force ? ['--force'] : [])]
  const run = runKitCli(kitPath, args)
  if (run.status !== 0) {
    const msg = run.error ?? (run.stderr.trim() || run.stdout.trim() || `siso-kit exited ${run.status}`)
    const kept = lock.present && /\bkept\s+local\s+edits\b/i.test(run.stdout) && !/\b0\s+kept\b/i.test(run.stdout)
    issues.push({ step: 'kit', kind: kept ? 'conflict' : 'error', path: 'kit.lock', message: msg })
    return { step: { ...base, status: kept ? 'conflict' : 'error', detail: msg }, issues }
  }
  const verified = inspectKit(kitPath, target, 'check', { present: true, guide: 'own' }, { ...base, kitLockPresent: true }, opts)
  if (verified.issues.length) return verified
  if (!lock.present) return { step: { ...base, status: 'initialized', kitLockPresent: true, detail: 'siso-kit init completed and doctor clean' }, issues }
  const zeroUpdate = /\b0\s+updated,\s+\d+\s+unchanged,\s+0\s+kept\b/.test(run.stdout)
  const hasChange = !zeroUpdate || /\b(?:removed|repinned)\s+/.test(run.stdout)
  return {
    step: {
      ...base, status: hasChange ? 'synced' : 'unchanged', kitLockPresent: true,
      detail: hasChange ? run.stdout.trim().split('\n')[0] || 'siso-kit synced and doctor clean' : 'siso-kit already in sync and doctor clean',
    },
    issues,
  }
}
