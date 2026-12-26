// SPDX-License-Identifier: MIT
// Agent-readiness dimension: AGENTS.md / CLAUDE.md boot budget (<=4096B), root directory cleanliness, and JSON manifest validity.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord } from '../../contract/contract.api.ts';
import { clamp100, safeParseJson } from './types.ts';
import type { DimensionFinding, DimensionScore } from './types.ts';

const AGENTS_MD_IDEAL_BYTES = 4096;
const ROOT_DIRS_IDEAL = 6;
const IGNORED_ROOT_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'scratch', 'tmp', 'target', 'vendor']);

function checkBootDocs(
  root: string,
  findings: DimensionFinding[],
): { readonly agentsBytes: number | null; readonly claudeBytes: number | null; readonly penalty: number } {
  let penalty = 0;
  const agentsPath = join(root, 'AGENTS.md');
  let agentsBytes: number | null = null;
  if (!existsSync(agentsPath)) {
    penalty += 25;
    findings.push({
      id: 'agent:missing-agents-md',
      severity: 'high',
      message: 'AGENTS.md missing at repository root.',
      fix: 'Add a concise <= 4096-byte AGENTS.md describing commands, architectural walls, and layout.',
      count: 1,
      penalty: 25,
      samples: [{ file: 'AGENTS.md', line: 0, detail: 'missing' }],
    });
  } else {
    agentsBytes = statSync(agentsPath).size;
    if (agentsBytes === 0) {
      penalty += 25;
      findings.push({
        id: 'agent:empty-agents-md',
        severity: 'high',
        message: 'AGENTS.md is empty (0 bytes).',
        fix: 'Populate AGENTS.md with concise commands, walls, and layout (<= 4096 bytes).',
        count: 1,
        penalty: 25,
        samples: [{ file: 'AGENTS.md', line: 1, detail: '0 bytes' }],
      });
    } else if (agentsBytes > AGENTS_MD_IDEAL_BYTES) {
      const p = Math.min(25, Math.ceil((agentsBytes - AGENTS_MD_IDEAL_BYTES) / 512) * 3);
      penalty += p;
      findings.push({
        id: 'agent:oversized-agents-md',
        severity: 'medium',
        message: `AGENTS.md is ${agentsBytes} bytes (ideal <= ${AGENTS_MD_IDEAL_BYTES} bytes).`,
        fix: 'Trim AGENTS.md to <= 4096 bytes and move deep docs into linked files.',
        count: 1,
        penalty: p,
        samples: [{ file: 'AGENTS.md', line: 1, detail: `${agentsBytes} bytes` }],
      });
    }
  }
  const claudePath = join(root, 'CLAUDE.md');
  const claudeBytes = existsSync(claudePath) ? statSync(claudePath).size : null;
  if (claudeBytes !== null && claudeBytes > AGENTS_MD_IDEAL_BYTES) {
    const p = Math.min(10, Math.ceil((claudeBytes - AGENTS_MD_IDEAL_BYTES) / 1024) * 3);
    penalty += p;
    findings.push({
      id: 'agent:oversized-claude-md',
      severity: 'low',
      message: `CLAUDE.md is ${claudeBytes} bytes (ideal <= ${AGENTS_MD_IDEAL_BYTES} bytes).`,
      fix: 'Keep CLAUDE.md at or under 4096 bytes to protect boot context.',
      count: 1,
      penalty: p,
      samples: [{ file: 'CLAUDE.md', line: 1, detail: `${claudeBytes} bytes` }],
    });
  }
  return { agentsBytes, claudeBytes, penalty };
}

function checkKnowledgeManifests(
  root: string,
  findings: DimensionFinding[],
): { readonly presentManifests: number; readonly validManifests: number; readonly penalty: number } {
  const names = ['layers.json', 'SOURCES.json', 'site-facts.json'] as const;
  let presentManifests = 0;
  let validManifests = 0;
  let penalty = 0;
  for (const name of names) {
    const full = join(root, name);
    if (!existsSync(full)) continue;
    presentManifests += 1;
    const parsed = safeParseJson(readFileSync(full, 'utf8'));
    if (!parsed.ok) {
      penalty += 20;
      findings.push({
        id: `agent:invalid-${name}`,
        severity: 'high',
        message: `${name} is not valid JSON (${parsed.error.slice(0, 80)}).`,
        fix: `Fix JSON syntax errors in ${name}.`,
        count: 1,
        penalty: 20,
        samples: [{ file: name, line: 1, detail: 'invalid JSON' }],
      });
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
      findings.push({
        id: `agent:malformed-${name}`,
        severity: 'medium',
        message: `${name} failed structural validation.`,
        fix: `Ensure ${name} holds a valid non-empty manifest structure.`,
        count: 1,
        penalty: 12,
        samples: [{ file: name, line: 1, detail: 'malformed schema' }],
      });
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
    findings.push({
      id: 'agent:root-dir-sprawl',
      severity: 'low',
      message: `${topDirs.length} top-level directories (ideal <= ${ROOT_DIRS_IDEAL} for fresh flagships).`,
      fix: 'Consolidate top-level folders so agents navigate the repo in one glance.',
      count: topDirs.length - ROOT_DIRS_IDEAL,
      penalty: dirPenalty,
      samples: topDirs.slice(0, 5).map((d) => ({ file: d, line: 0, detail: 'top-level directory' })),
    });
  }
  const man = checkKnowledgeManifests(root, findings);
  const score = clamp100(100 - (boot.penalty + dirPenalty + man.penalty));
  const invalidManifests = man.presentManifests - man.validManifests;
  const partnerOk = boot.agentsBytes !== null && boot.agentsBytes > 0 && boot.agentsBytes <= AGENTS_MD_IDEAL_BYTES && invalidManifests === 0;
  const agentsStr = boot.agentsBytes === null ? 'missing' : `${boot.agentsBytes}B`;
  return {
    id: 'agentReadiness',
    label: 'Agent-Readiness & Knowledge Hygiene',
    status: 'MEASURED',
    score,
    summary: `AGENTS.md=${agentsStr}, rootDirs=${topDirs.length}, manifests=${man.validManifests}/${man.presentManifests}`,
    partner: {
      name: 'boot-payload-and-manifests',
      value: `AGENTS.md=${agentsStr}, rootDirs=${topDirs.length}, valid=${man.validManifests}/${man.presentManifests}`,
      ok: partnerOk,
      detail: partnerOk ? 'Boot payload <= 4096B and all present manifests valid.' : 'Fix AGENTS.md size/presence or invalid manifests.',
    },
    findings,
    metrics: {
      agentsMdBytes: boot.agentsBytes ?? -1,
      claudeMdBytes: boot.claudeBytes ?? -1,
      topLevelDirs: topDirs.length,
      presentManifests: man.presentManifests,
      validManifests: man.validManifests,
    },
  };
}
