// Deterministic projection: registry -> INDEX.md + MANIFEST.json, built ON DEMAND into a build folder (default .out/gq).
// It is never committed: a committed index is the file every parallel PR rewrites. No timestamps, no absolute paths.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { detectConflicts, type Conflict, type Warning } from './conflicts.ts';
import { loadRegistry, type Registry } from './registry.ts';

const GENERATOR = 'siso-gq-project';
const esc = (s: string): string => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

export function buildProjection(reg: Registry): Record<string, string> {
  const questions = reg.records.map((r) => ({
    id: r.id, title: r.title, state: r.state, reviewDueAt: r.reviewDueAt,
    falsifierCount: r.falsifiers.length, falsifiers: r.falsifiers,
    verdict: r.verdict || null, mergeInto: r.mergeInto, source: r.file,
  }));
  const manifest = {
    generated: true, generatedBy: GENERATOR,
    doNotEdit: 'Built on demand from the registry; never committed.',
    sourceHash: reg.hash, count: questions.length, skippedSources: reg.skipped, questions,
  };
  const lines = [
    `<!-- generated-by: ${GENERATOR} | source-hash: ${reg.hash ?? ''} | DO NOT COMMIT -->`,
    '# God Questions: index', '',
    '| ID | Title | State | Falsifiers | Review due | Source |', '|---|---|---|---|---|---|',
    ...questions.map((q) => `| ${q.id} | ${esc(q.title)} | ${esc(q.state)} | ${q.falsifierCount} | ${q.reviewDueAt ?? ''} | ${esc(q.source)} |`),
    '', `${questions.length} questions. Source hash \`${(reg.hash ?? '').slice(0, 12)}\`.`, '',
  ];
  return { 'INDEX.md': lines.join('\n'), 'MANIFEST.json': `${JSON.stringify(manifest, null, 2)}\n` };
}

export interface ProjectResult { code: 0 | 1 | 2; messages: string[]; conflicts: Conflict[]; warnings: Warning[]; files?: Record<string, string> }

export function runProject(opts: { registryDir: string; outDir: string; check?: boolean; repoRoot?: string }): ProjectResult {
  const reg = loadRegistry(opts.registryDir);
  if (reg.missing || reg.errors.length) return { code: 2, messages: reg.errors, conflicts: [], warnings: [] };
  const root = resolve(opts.repoRoot ?? process.cwd());
  const rel = relative(root, resolve(opts.outDir)).split('\\').join('/');
  if (/^GOD-QUESTIONS(\/|$)/.test(rel) || /(^|\/)docs\/generated(\/|$)/.test(rel)) {
    return {
      code: 2,
      messages: [
        `refusing to project into ${rel}: the projection is built on demand (default .out/gq) and never committed; `
        + 'a second copy of the registry is what GQ-009 forbids',
      ],
      conflicts: [], warnings: [],
    };
  }
  const { conflicts, warnings } = detectConflicts(reg.records);
  if (conflicts.length) {
    return {
      code: 1,
      messages: [...conflicts.map((c) => `CONFLICT [${c.kind}] ${c.detail}`), `${conflicts.length} GQ conflict(s): refusing to project.`],
      conflicts, warnings,
    };
  }
  const files = buildProjection(reg);
  if (opts.check) {
    return {
      code: 0,
      messages: [`ok: ${reg.records.length} questions, no conflicts, projection builds (${warnings.length} warning(s))`],
      conflicts, warnings, files,
    };
  }
  mkdirSync(opts.outDir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(opts.outDir, name), body);
  return { code: 0, messages: [`wrote ${Object.keys(files).join(', ')} to ${opts.outDir} (${reg.records.length} questions)`], conflicts, warnings, files };
}

