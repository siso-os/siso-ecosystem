// adapters: five frontier upstream tools evaluated under Adopt > Fork > Build. `beads` and `openspec` are adopted
// per-repo, `git-ai` is optional, and `entire` + `claude-mem` are hard-forbidden on ALL repos (private or public-mit).
import { spawnSync } from 'node:child_process';
import { finding, report } from '../rewrite-gates/index.ts';
import type { Finding, GateReport } from '../rewrite-gates/index.ts';
import { ADAPTER_IDS, isOneOf, REPO_VISIBILITIES } from './types.ts';
import type { AdapterId, AdapterSpec } from './types.ts';

const GATE = 'agent-kit-adapters';
const hard = (code: string, at: string, message: string): Finding => finding(GATE, code, 'hard', at, message);
const ALLOWED_LICENSES: ReadonlySet<string> = new Set(['MIT', 'Apache-2.0']);

const V = ['--version'], OPEN = { privateRepoOnly: false, privateLocalOnly: false } as const;
export const ADAPTERS: readonly AdapterSpec[] = [
  { id: 'beads', upstream: 'gastownhall/beads', license: 'MIT', cli: 'bd', probeArgs: V, artifacts: ['.beads/issues.jsonl'], policy: 'adopted', ...OPEN,
    purpose: 'per-repo git-native issue ledger: every deferred item routes to a bead (strict house isolation)' },
  { id: 'entire', upstream: 'entireio/cli', license: 'MIT', cli: 'entire', probeArgs: V, artifacts: ['refs/entire/checkpoints/'], policy: 'forbidden',
    rejectionReason: 'commits raw session transcripts into git refs (violates no-transcripts wall even on private repos)', ...OPEN, privateRepoOnly: true,
    purpose: 'REJECTED: session checkpoints with raw transcripts in git refs; use git trailers instead' },
  { id: 'git-ai', upstream: 'git-ai-project/git-ai', license: 'Apache-2.0', cli: 'git-ai', probeArgs: V, artifacts: ['refs/notes/ai'], policy: 'optional',
    ...OPEN, purpose: 'optional line-level AI attribution in git notes (records who, not why)' },
  { id: 'openspec', upstream: 'Fission-AI/OpenSpec', license: 'MIT', cli: 'openspec', probeArgs: V, artifacts: ['openspec/changes/'], policy: 'adopted',
    ...OPEN, purpose: 'spec-first delta proposals (ADDED/MODIFIED/REMOVED): every spec change routes to a change folder' },
  { id: 'claude-mem', upstream: 'thedotmack/claude-mem', license: 'Apache-2.0', cli: 'claude-mem', probeArgs: V, artifacts: ['~local:sqlite-fts5'],
    policy: 'forbidden', rejectionReason: 'mixes cross-house memory across tenants in one local SQLite store (violates tenant isolation)', ...OPEN,
    privateLocalOnly: true, purpose: 'REJECTED: cross-house local SQLite memory store; use per-repo beads + kb instead' },
  { id: 'familiar', upstream: 'sisodias/siso-agent-stack', license: 'MIT', cli: 'siso-familiar', probeArgs: ['--help'],
    artifacts: ['.familiar/policy.json', '.t3/workflows/global-familiar.ts'], policy: 'adopted', ...OPEN,
    purpose: 'T3-native autonomous codebase autopilot with cross-vendor judge, oracle membrane and bounded <=10% tithe' },
];

export const adapterById = (id: AdapterId, specs: readonly AdapterSpec[] = ADAPTERS): AdapterSpec | undefined => specs.find((s) => s.id === id);

/** Structural check of the adapter table itself: unique ids, known ids, allowed licences, portable artifact paths. */
export function validateAdapterDeclarations(specs: readonly AdapterSpec[] = ADAPTERS): GateReport {
  const findings: Finding[] = [];
  const seen = new Set<string>();
  for (const s of specs) {
    const at = `adapter:${s.id}`;
    if (!isOneOf(ADAPTER_IDS, s.id)) findings.push(hard('ADAPTER_UNKNOWN_ID', at, 'id is not a declared adapter'));
    if (seen.has(s.id)) findings.push(hard('ADAPTER_DUPLICATE', at, 'declared twice'));
    seen.add(s.id);
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s.upstream)) findings.push(hard('ADAPTER_BAD_UPSTREAM', at, 'upstream is not owner/repo'));
    if (!ALLOWED_LICENSES.has(s.license)) findings.push(hard('ADAPTER_LICENSE', at, `licence ${s.license} is not MIT or Apache-2.0`));
    if (!/^[a-z][a-z0-9-]*$/.test(s.cli)) findings.push(hard('ADAPTER_BAD_CLI', at, 'cli must be a bare binary name'));
    if (s.artifacts.length === 0) findings.push(hard('ADAPTER_NO_ARTIFACTS', at, 'declares no artifact location'));
    const absolute = s.artifacts.filter((a) => a.startsWith('/') || /^[A-Za-z]:[\\/]/.test(a) || a.includes('..'));
    findings.push(...absolute.map(() => hard('ADAPTER_ABSOLUTE_ARTIFACT', at, 'artifact path must be repo-relative')));
  }
  for (const id of ADAPTER_IDS) if (!seen.has(id)) findings.push(hard('ADAPTER_MISSING', `adapter:${id}`, 'not declared'));
  return report(GATE, findings, { adapters: specs.length });
}

/** The privacy wall: which adapters a repo of this visibility may enable. Unknown visibility or adapter fails closed. */
export function validateAdapterPolicy(repoVisibility: unknown, enabledAdapters: readonly unknown[], specs: readonly AdapterSpec[] = ADAPTERS): GateReport {
  const findings: Finding[] = [];
  if (!isOneOf(REPO_VISIBILITIES, repoVisibility)) findings.push(hard('VISIBILITY_UNKNOWN', 'repoVisibility', 'must be "private" or "public-mit"'));
  const seen = new Set<string>();
  for (const raw of enabledAdapters) {
    const id = typeof raw === 'string' ? raw : '';
    const spec = isOneOf(ADAPTER_IDS, id) ? adapterById(id, specs) : undefined;
    if (spec === undefined) { findings.push(hard('ADAPTER_UNKNOWN', `adapter:${id || '?'}`, 'not an adopted adapter')); continue; }
    if (seen.has(id)) findings.push(hard('ADAPTER_DUPLICATE', `adapter:${id}`, 'enabled twice'));
    seen.add(id);
    const pub = repoVisibility === 'public-mit' && spec.policy !== 'forbidden';
    const why = [spec.policy === 'forbidden' ? `${spec.rejectionReason ?? 'forbidden by adapter privacy wall'} (blocked on all repos)` : '',
      pub && spec.privateRepoOnly ? 'private-repo-only (raw transcripts) enabled on a public-mit repo' : '',
      pub && spec.privateLocalOnly ? 'private local store enabled on a public-mit repo' : ''];
    for (const w of why.filter(Boolean)) findings.push(hard('PRIVACY_VIOLATION', `adapter:${id}`, w));
  }
  return report(GATE, findings, { enabled: seen.size });
}

/** The one seam to the outside world: run a binary with an argument list (never a shell); missing: it could not start at all. */
export interface ExecResult { readonly code: number; readonly stdout: string; readonly stderr: string; readonly missing: boolean }
export type ExecPort = (cmd: string, args: readonly string[]) => ExecResult;

export const nodeExec: ExecPort = (cmd, args) => {
  const r = spawnSync(cmd, [...args], { encoding: 'utf8', timeout: 10_000, shell: false });
  const missing = r.error !== undefined && 'code' in r.error && r.error.code === 'ENOENT';
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', missing };
};

export interface AdapterProbe { readonly id: AdapterId; readonly cli: string; readonly installed: boolean; readonly version: string | null }

/** Asks each adapter's real CLI for its version through `run`; a missing binary is reported, never faked. */
export function probeAdapters(run: ExecPort = nodeExec, specs: readonly AdapterSpec[] = ADAPTERS): AdapterProbe[] {
  return specs.map((s) => {
    const r = run(s.cli, s.probeArgs);
    const installed = !r.missing && r.code === 0;
    return { id: s.id, cli: s.cli, installed, version: installed ? (/\d+\.\d+\.\d+(?:[-+][\w.]+)?/.exec(`${r.stdout}\n${r.stderr}`)?.[0] ?? null) : null };
  });
}
