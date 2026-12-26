// SPDX-License-Identifier: MIT
// Agent-readiness dimension: AGENTS.md / CLAUDE.md boot budget (<=4096B), root directory cleanliness, and JSON manifest validity.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord } from '../../contract/contract.api.ts';
import { clamp100, mkDim, mkFinding, mkHit, mkPartner, safeParseJson, safeReadUtf8 } from './types.ts';
import type { DimensionFinding, DimensionScore } from './types.ts';

const AGENTS_MD_IDEAL_BYTES = 4096;
const ROOT_DIRS_IDEAL = 6;
const IGNORED_ROOT_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'scratch', 'tmp', 'target', 'vendor']);

function checkBootDocs(root: string, findings: DimensionFinding[]): {
  readonly agentsBytes: number | null; readonly claudeBytes: number | null; readonly penalty: number;
} {
  let penalty = 0;
  const agentsPath = join(root, 'AGENTS.md');
  let agentsBytes: number | null = null;
  if (!existsSync(agentsPath)) {
    penalty += 25;
    findings.push(mkFinding('agent:missing-agents-md', 'high', 'AGENTS.md missing at repository root.',
      'Add a concise <= 4096-byte AGENTS.md describing commands, architectural walls, and layout.', 1, 25, [mkHit('AGENTS.md', 0, 'missing')]));
  } else {
    agentsBytes = statSync(agentsPath).size;
    if (agentsBytes === 0) {
      penalty += 25;
      findings.push(mkFinding('agent:empty-agents-md', 'high', 'AGENTS.md is empty (0 bytes).',
        'Populate AGENTS.md with concise commands, walls, and layout (<= 4096 bytes).', 1, 25, [mkHit('AGENTS.md', 1, '0 bytes')]));
    } else if (agentsBytes > AGENTS_MD_IDEAL_BYTES) {
      const p = Math.min(25, Math.ceil((agentsBytes - AGENTS_MD_IDEAL_BYTES) / 512) * 3);
      penalty += p;
      findings.push(mkFinding('agent:oversized-agents-md', 'medium', `AGENTS.md is ${agentsBytes} bytes (ideal <= ${AGENTS_MD_IDEAL_BYTES} bytes).`,
        'Trim AGENTS.md to <= 4096 bytes and move deep docs into linked files.', 1, p, [mkHit('AGENTS.md', 1, `${agentsBytes} bytes`)]));
    }
  }
  const claudePath = join(root, 'CLAUDE.md');
  const claudeBytes = existsSync(claudePath) ? statSync(claudePath).size : null;
  if (claudeBytes !== null && claudeBytes > AGENTS_MD_IDEAL_BYTES) {
    const p = Math.min(10, Math.ceil((claudeBytes - AGENTS_MD_IDEAL_BYTES) / 1024) * 3);
    penalty += p;
    findings.push(mkFinding('agent:oversized-claude-md', 'low', `CLAUDE.md is ${claudeBytes} bytes (ideal <= ${AGENTS_MD_IDEAL_BYTES} bytes).`,
      'Keep CLAUDE.md at or under 4096 bytes to protect boot context.', 1, p, [mkHit('CLAUDE.md', 1, `${claudeBytes} bytes`)]));
  }
  return { agentsBytes, claudeBytes, penalty };
}

type Profile = 'bedrock' | 'agent-os' | 'bedrock-machine' | 'great-library';

function names(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((n) => typeof n === 'string' && n.trim() !== '') && new Set(v).size === v.length;
}

function agentLayers(rows: readonly unknown[]): boolean {
  const folders = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row)) return false;
    const folder = row['folder'], imports = row['mayImport'], order = row['order'];
    if (typeof folder !== 'string' || !folder.trim() || folders.has(folder)) return false;
    if (!names(imports) || !imports.every((target) => folders.has(target))) return false;
    if (order !== null && order !== folders.size) return false;
    folders.add(folder);
  }
  return folders.size > 0;
}

function layerProfile(v: unknown): Profile | null {
  if (!isRecord(v)) return null;
  const layers = v['layers'], order = v['order'], packages = v['packages'];
  if (v['schema'] === 'siso.layers/1') {
    if (Array.isArray(layers)) return agentLayers(layers) ? 'agent-os' : null;
    if (!isRecord(layers) || !Object.keys(layers).length) return null;
    for (const [folder, row] of Object.entries(layers)) {
      if (!isRecord(row) || !names(row['mayUse'])) return null;
      for (const target of row['mayUse']) {
        const dependency = layers[target];
        if (target === folder || !isRecord(dependency) || dependency['forbidden'] === true) return null;
      }
    }
    return 'bedrock-machine';
  }
  if (!names(order) || !order.length) return null;
  if (v['schema'] === 'great-library.layers/1') {
    const outside = v['outside_the_order'];
    return names(outside) && outside.every((n) => !order.includes(n)) ? 'great-library' : null;
  }
  if (!isRecord(packages) || !Object.keys(packages).length) return null;
  return Object.values(packages).every((layer) => typeof layer === 'string' ? order.includes(layer)
    : typeof layer === 'number' && Number.isInteger(layer) && order[layer] !== undefined) ? 'bedrock' : null;
}

function validFacts(v: unknown, profile: Profile | null, declared: boolean): boolean {
  if (!isRecord(v)) return false;
  if (v['schema'] === 'siso.site-facts/2') {
    const hash = (s: unknown): boolean => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
    return v['id'] === profile && v['domain'] === (profile === 'bedrock-machine' ? 'bedrock' : profile)
      && hash(v['inputsSha256']) && hash(v['inventorySha256']) && Array.isArray(v['counts']) && Array.isArray(v['results']);
  }
  if (v['schema'] === 'siso.site-facts/1') return (v['repository'] ?? v['repo']) === `siso-os/${profile}`;
  return !declared && (profile === null || profile === 'bedrock') && Object.keys(v).length > 0;
}

function validSources(v: unknown, profile: Profile | null): boolean {
  if (profile === null || profile === 'bedrock') return Array.isArray(v) ? v.length > 0 : isRecord(v) && Object.keys(v).length > 0;
  const schema = profile === 'great-library' ? 'great-library.sources/1' : 'siso.sources/1';
  return isRecord(v) && v['schema'] === schema && Array.isArray(v['sources']) && v['sources'].length > 0 && v['sources'].every(isRecord);
}

function checkKnowledgeManifests(root: string, findings: DimensionFinding[]) {
  const declared = safeParseJson(safeReadUtf8(join(root, 'ECOSYSTEM.json')) ?? 'null');
  const inventory = declared.ok && isRecord(declared.value) ? declared.value['inspection'] : null;
  const id = isRecord(inventory) ? inventory['id'] : null;
  const present = new Set<string>();
  let nativeSources = false;
  let profile: Profile | null = null;
  let validManifests = 0;
  let penalty = 0;
  for (const name of ['layers.json', 'SOURCES.json', 'site-facts.json'] as const) {
    const raw = safeReadUtf8(join(root, name));
    if (raw === null) continue;
    present.add(name);
    const parsed = safeParseJson(raw);
    if (!parsed.ok) {
      penalty += 20;
      findings.push(mkFinding(`agent:invalid-${name}`, 'high', `${name} is not valid JSON (${parsed.error.slice(0, 80)}).`,
        `Fix JSON syntax errors in ${name}.`, 1, 20, [mkHit(name, 1, 'invalid JSON')]));
      continue;
    }
    const v = parsed.value;
    if (name === 'layers.json') profile = layerProfile(v);
    if (name === 'SOURCES.json' && isRecord(v)) {
      nativeSources = v['schema'] === 'siso.sources/1' || v['schema'] === 'great-library.sources/1';
    }
    const ok = name === 'layers.json' ? profile !== null && (id === null || id === profile)
      : name === 'SOURCES.json' ? validSources(v, profile) : validFacts(v, profile, id !== null);
    if (ok) {
      validManifests += 1;
    } else {
      penalty += 12;
      findings.push(mkFinding(`agent:malformed-${name}`, 'medium', `${name} failed structural validation.`,
        `Check ${name} against the repository profile.`, 1, 12, [mkHit(name, 1, 'malformed schema')]));
    }
  }
  // Keep the observed fraction honest. A missing mandatory file is a separate failure, even with 1/1 valid.
  const flagship = profile ?? id;
  if (flagship !== null || nativeSources) {
    const required = ['layers.json', 'site-facts.json'];
    if (flagship !== 'bedrock') required.push('SOURCES.json');
    for (const name of required) {
      if (present.has(name)) continue;
      penalty += 12;
      findings.push(mkFinding(`agent:missing-${name}`, 'high', `${name} is required.`,
        `Restore ${name} at the repository root.`, 1, 12, [mkHit(name, 0, 'missing')]));
    }
  }
  return { presentManifests: present.size, validManifests, penalty };
}

export function scoreAgentReadiness(root: string): DimensionScore {
  const findings: DimensionFinding[] = [];
  const boot = checkBootDocs(root, findings);
  const topDirs = readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !IGNORED_ROOT_DIRS.has(e.name))
    .map((e) => e.name)
    .toSorted();
  let dirPenalty = 0;
  if (topDirs.length > ROOT_DIRS_IDEAL) {
    dirPenalty = Math.min(20, (topDirs.length - ROOT_DIRS_IDEAL) * 2);
    findings.push(mkFinding('agent:root-dir-sprawl', 'low', `${topDirs.length} top-level directories (ideal <= ${ROOT_DIRS_IDEAL} for fresh flagships).`,
      'Consolidate top-level folders so agents navigate the repo in one glance.', topDirs.length - ROOT_DIRS_IDEAL, dirPenalty,
      topDirs.slice(0, 5).map((d) => mkHit(d, 0, 'top-level directory'))));
  }
  const man = checkKnowledgeManifests(root, findings);
  const score = clamp100(100 - (boot.penalty + dirPenalty + man.penalty));
  const partnerOk = boot.agentsBytes !== null && boot.agentsBytes > 0
    && boot.agentsBytes <= AGENTS_MD_IDEAL_BYTES && man.penalty === 0;
  const agentsStr = boot.agentsBytes === null ? 'missing' : `${boot.agentsBytes}B`;
  const summary = `AGENTS.md=${agentsStr}, rootDirs=${topDirs.length}, manifests=${man.validManifests}/${man.presentManifests}`;
  const p = mkPartner('boot-payload-and-manifests', `AGENTS.md=${agentsStr}, rootDirs=${topDirs.length}, valid=${man.validManifests}/${man.presentManifests}`,
    partnerOk, partnerOk ? 'Boot payload <= 4096B and required manifests present and valid.' : 'Fix AGENTS.md size/presence or missing or invalid manifests.');
  const m = { agentsMdBytes: boot.agentsBytes ?? -1, claudeMdBytes: boot.claudeBytes ?? -1,
    topLevelDirs: topDirs.length, presentManifests: man.presentManifests, validManifests: man.validManifests };
  return mkDim('agentReadiness', 'Agent-Readiness & Knowledge Hygiene', 'MEASURED', score, summary, p, findings, m);
}
