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

function checkKnowledgeManifests(root: string, findings: DimensionFinding[]): {
  readonly presentManifests: number; readonly validManifests: number; readonly penalty: number;
} {
  let presentManifests = 0;
  let validManifests = 0;
  let penalty = 0;
  for (const name of ['layers.json', 'SOURCES.json', 'site-facts.json'] as const) {
    const raw = safeReadUtf8(join(root, name));
    if (raw === null) continue;
    presentManifests += 1;
    const parsed = safeParseJson(raw);
    if (!parsed.ok) {
      penalty += 20;
      findings.push(mkFinding(`agent:invalid-${name}`, 'high', `${name} is not valid JSON (${parsed.error.slice(0, 80)}).`,
        `Fix JSON syntax errors in ${name}.`, 1, 20, [mkHit(name, 1, 'invalid JSON')]));
      continue;
    }
    const v = parsed.value;
    const ok = name === 'layers.json'
      ? isRecord(v) && Array.isArray(v['order']) && v['order'].length > 0 && isRecord(v['packages'])
      : name === 'SOURCES.json'
        ? (isRecord(v) && Object.keys(v).length > 0) || (Array.isArray(v) && v.length > 0)
        : isRecord(v) && Object.keys(v).length > 0;
    if (ok) {
      validManifests += 1;
    } else {
      penalty += 12;
      findings.push(mkFinding(`agent:malformed-${name}`, 'medium', `${name} failed structural validation.`,
        `Ensure ${name} holds a valid non-empty manifest structure.`, 1, 12, [mkHit(name, 1, 'malformed schema')]));
    }
  }
  return { presentManifests, validManifests, penalty };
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
    && boot.agentsBytes <= AGENTS_MD_IDEAL_BYTES && man.presentManifests === man.validManifests;
  const agentsStr = boot.agentsBytes === null ? 'missing' : `${boot.agentsBytes}B`;
  const summary = `AGENTS.md=${agentsStr}, rootDirs=${topDirs.length}, manifests=${man.validManifests}/${man.presentManifests}`;
  const p = mkPartner('boot-payload-and-manifests', `AGENTS.md=${agentsStr}, rootDirs=${topDirs.length}, valid=${man.validManifests}/${man.presentManifests}`,
    partnerOk, partnerOk ? 'Boot payload <= 4096B and all present manifests valid.' : 'Fix AGENTS.md size/presence or invalid manifests.');
  const m = { agentsMdBytes: boot.agentsBytes ?? -1, claudeMdBytes: boot.claudeBytes ?? -1,
    topLevelDirs: topDirs.length, presentManifests: man.presentManifests, validManifests: man.validManifests };
  return mkDim('agentReadiness', 'Agent-Readiness & Knowledge Hygiene', 'MEASURED', score, summary, p, findings, m);
}
