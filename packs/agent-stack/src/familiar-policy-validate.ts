// Familiar v0 fail-closed policy validator and symlink-safe loader.
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  assertCrossVendor,
  defaultFamiliarPolicy,
  FAMILIAR_POLICY_SCHEMA,
  HARD_TITHE_CEILING_PCT,
  knownVendorFamily,
  MAX_WIP_PRS,
  MIN_RESERVE_PCT,
  vendorFamily,
  type FamiliarPolicy,
} from './familiar-policy.ts'
import { parseJson } from './parse-json.ts'

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** Fail-closed policy validator. Enforces cross-vendor judge, <=10% tithe ceiling, reserve floor, and frozen paths. */
export function validateFamiliarPolicy(raw: unknown): { ok: boolean; errors: string[]; policy?: FamiliarPolicy } {
  const errors: string[] = []
  if (!isObj(raw)) return { ok: false, errors: ['policy must be a JSON object'] }
  if (raw['schema'] !== FAMILIAR_POLICY_SCHEMA) errors.push(`schema must be "${FAMILIAR_POLICY_SCHEMA}"`)
  if (typeof raw['baseBranch'] !== 'string' || !raw['baseBranch'].trim() || !/^[A-Za-z0-9._/-]+$/.test(raw['baseBranch'])) {
    errors.push('baseBranch must be a safe branch name')
  }
  if (!Number.isInteger(raw['maxOpenPrs']) || (raw['maxOpenPrs'] as number) < 1 || (raw['maxOpenPrs'] as number) > MAX_WIP_PRS) {
    errors.push(`maxOpenPrs must be an integer in 1..${MAX_WIP_PRS}`)
  }
  if (!Number.isInteger(raw['maxDiffFiles']) || (raw['maxDiffFiles'] as number) < 1) errors.push('maxDiffFiles must be a positive integer')
  if (!Number.isInteger(raw['maxDiffLoc']) || (raw['maxDiffLoc'] as number) < 1) errors.push('maxDiffLoc must be a positive integer')
  if (!isFiniteNum(raw['minEmv']) || raw['minEmv'] < 0) errors.push('minEmv must be a finite number >= 0')
  if (typeof raw['requireApproval'] !== 'boolean') errors.push('requireApproval must be boolean')
  if (raw['allowNewTests'] !== undefined && typeof raw['allowNewTests'] !== 'boolean') errors.push('allowNewTests must be boolean')

  if (!isObj(raw['lanes']) || !isObj(raw['lanes']['author']) || !isObj(raw['lanes']['judge'])) {
    errors.push('lanes.author and lanes.judge objects are required')
  } else {
    const a = raw['lanes']['author']
    const j = raw['lanes']['judge']
    for (const [who, obj] of [['lanes.author', a], ['lanes.judge', j]] as const) {
      for (const k of ['instanceId', 'model', 'vendor'] as const) {
        if (typeof obj[k] !== 'string' || !obj[k].trim()) errors.push(`${who}.${k} must be non-empty`)
      }
      if (typeof obj['vendor'] === 'string' && typeof obj['model'] === 'string') {
        const declared = vendorFamily(obj['vendor'])
        const inferredModel = knownVendorFamily(obj['model'])
        if (inferredModel && inferredModel !== declared) {
          errors.push(`VENDOR_MISMATCH: ${who}.model "${obj['model']}" (${inferredModel}) contradicts ${who}.vendor "${obj['vendor']}" (${declared})`)
        }
      }
    }
    if (typeof a['instanceId'] === 'string' && typeof j['instanceId'] === 'string' && a['instanceId'].trim() === j['instanceId'].trim()) {
      errors.push(`SAME_INSTANCE_JUDGE: lanes.author.instanceId and lanes.judge.instanceId cannot both be "${a['instanceId']}"`)
    }
    if (!isFiniteNum(a['maxPercent']) || a['maxPercent'] <= 0 || a['maxPercent'] > 85) errors.push('lanes.author.maxPercent must be in (0, 85]')
    if (!isFiniteNum(a['reservePercent']) || a['reservePercent'] < MIN_RESERVE_PCT || a['reservePercent'] >= 100) {
      errors.push(`lanes.author.reservePercent must be in [${MIN_RESERVE_PCT}, 100)`)
    }
    if (isFiniteNum(a['maxPercent']) && isFiniteNum(a['reservePercent']) && a['maxPercent'] + a['reservePercent'] > 100) {
      errors.push('lanes.author.maxPercent + reservePercent cannot exceed 100')
    }
    if (typeof a['vendor'] === 'string' && typeof j['vendor'] === 'string') {
      const xv = assertCrossVendor(a['vendor'], j['vendor'])
      if (!xv.ok && xv.error) errors.push(xv.error)
    }
  }

  if (!isObj(raw['tithe'])) {
    errors.push('tithe object is required')
  } else {
    const t = raw['tithe']
    if (typeof t['enabled'] !== 'boolean') errors.push('tithe.enabled must be boolean')
    if (t['mode'] !== 'subtractive-only' && t['mode'] !== 'gated') errors.push('tithe.mode must be "subtractive-only" | "gated"')
    if (!isFiniteNum(t['hardCeilingPct']) || t['hardCeilingPct'] <= 0 || t['hardCeilingPct'] > HARD_TITHE_CEILING_PCT) {
      errors.push(`tithe.hardCeilingPct must be in (0, ${HARD_TITHE_CEILING_PCT}]`)
    }
    if (!isFiniteNum(t['maxSharePct']) || t['maxSharePct'] < 0 || t['maxSharePct'] > HARD_TITHE_CEILING_PCT) {
      errors.push(`tithe.maxSharePct must be in [0, ${HARD_TITHE_CEILING_PCT}]`)
    }
    if (isFiniteNum(t['maxSharePct']) && isFiniteNum(t['hardCeilingPct']) && t['maxSharePct'] > t['hardCeilingPct']) {
      errors.push('tithe.maxSharePct cannot exceed tithe.hardCeilingPct')
    }
    if (!Number.isInteger(t['maxSelfPrsPerWeek']) || (t['maxSelfPrsPerWeek'] as number) < 0 || (t['maxSelfPrsPerWeek'] as number) > 3) {
      errors.push('tithe.maxSelfPrsPerWeek must be an integer in 0..3')
    }
    if (!Number.isInteger(t['minEchoes']) || (t['minEchoes'] as number) < 1) errors.push('tithe.minEchoes must be >= 1')
    if (!isFiniteNum(t['cooldownHours']) || t['cooldownHours'] < 1) errors.push('tithe.cooldownHours must be >= 1')
  }

  if (!isObj(raw['headroom'])) {
    errors.push('headroom object is required')
  } else {
    const h = raw['headroom']
    for (const k of ['maxRepoBytes', 'maxFileBytes', 'bootMaxBytes', 'skillMaxLines'] as const) {
      if (!Number.isInteger(h[k]) || (h[k] as number) <= 0) errors.push(`headroom.${k} must be a positive integer`)
    }
    if (!isFiniteNum(h['warnPct']) || !isFiniteNum(h['failPct']) || h['warnPct'] <= 0 || h['warnPct'] >= h['failPct'] || h['failPct'] > 100) {
      errors.push('headroom must satisfy 0 < warnPct < failPct <= 100')
    }
  }

  if (!Array.isArray(raw['frozenPaths']) || !raw['frozenPaths'].every((x) => typeof x === 'string' && x.trim().length > 0)) {
    errors.push('frozenPaths must be a string array')
  }
  if (!Array.isArray(raw['verifyCmds']) || raw['verifyCmds'].length === 0 || !raw['verifyCmds'].every((x) => typeof x === 'string' && x.trim().length > 0)) {
    errors.push('verifyCmds must be a non-empty string array')
  }

  // Every FamiliarPolicy field is checked above, so an empty error list is the proof of the shape.
  const isValidated = (value: unknown): value is FamiliarPolicy => errors.length === 0 && isObj(value)
  return isValidated(raw) ? { ok: true, errors: [], policy: raw } : { ok: false, errors }
}

/** Load `.familiar/policy.json` from a repo (refusing symlinks), or return defaults when absent. */
export function loadFamiliarPolicy(repoDir: string): { ok: boolean; path: string | null; errors: string[]; policy?: FamiliarPolicy } {
  const dir = join(repoDir, '.familiar')
  const p = join(dir, 'policy.json')
  if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) {
    return { ok: false, path: p, errors: ['SYMLINK_POLICY_REFUSED: .familiar directory cannot be a symlink'] }
  }
  if (!existsSync(p)) return { ok: true, path: null, errors: [], policy: defaultFamiliarPolicy() }
  if (lstatSync(p).isSymbolicLink() || !lstatSync(p).isFile()) {
    return { ok: false, path: p, errors: ['SYMLINK_POLICY_REFUSED: .familiar/policy.json must be a regular file'] }
  }
  let parsed: unknown
  try { parsed = parseJson(readFileSync(p, 'utf8')) } catch (e) {
    return { ok: false, path: p, errors: [`invalid JSON in ${p}: ${(e as Error).message}`] }
  }
  return { ...validateFamiliarPolicy(parsed), path: p }
}
