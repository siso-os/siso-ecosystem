// The one list of the tools CI's jobs and the agents' test box install (.github/ci-tools.sh), watched as closely as the jobs that run it: the
// pin is over all of it, so a changed sum or a tool left out is red until somebody writes down that it is meant. The rest is what no pin
// may excuse: a download without its sum, a version that moves, a tool a job fetches past the list.
import { isRecord } from '../contract/contract.api.ts';
import type { V2Finding as Finding } from '../gates/index.ts';
import { pinnedDownloads, RUNS_LIST, workflowJobs } from './workflow-and-lint-lock.ts';
import { pin, WORKFLOW_PINS } from './workflow-pins.ts';

export const TOOL_LIST = '.github/ci-tools.sh';
/** `get <file> <sha256 for arm64> <for amd64> '<url with {arm64|amd64}>'`, the only way the list fetches a file. */
const GET = /^get \S+ [0-9a-f]{64} [0-9a-f]{64} 'https:\/\/[^\s'{]+\{[^|{}']+\|[^|{}']+\}[^\s'{}]*'$/;
const FETCH = '  curl --retry 4 --retry-all-errors -fsSLo "$1" "$url"\n  echo "$sum  $1" | sha256sum -c -\n}\n';
/** npm, pip and docker by name: each package at one version. */
const PACKAGES = /\b(?:npm install -g|pip install -q --python \S+) (.+)$/;
const EXACT = /^@?[\w./-]+(?:@|==)\d+\.\d+\.\d+$/;

const finding = (rule: string, line: number, message: string, fix: string): Finding =>
  ({ gate: 'workflow-lock', rule, file: TOOL_LIST, line, message, fix, see: 'packages/teeth/tool-list.ts', severity: 'error', kind: 'safety' });

/** The list without its comments, each line where it was; a line that goes on in the next ends in a space. */
const bare = (list: string): string =>
  list.split('\n').map((l) => /^\s*#/.test(l) ? '' : l.replace(/\s+#.*$/, '').replace(/\\$/, ' ')).join('\n');

/** The list is what was last checked, every line of it fetches one version by its sum, and the jobs that need tools run it. */
export function checkToolList(workflow: string, list: string | null, pins: unknown): Finding[] {
  if (list === null) {
    return workflow.includes(TOOL_LIST) ? [finding('workflow/tool-list', 1, 'the list of tools is gone, and jobs run it.', `restore ${TOOL_LIST}.`)] : [];
  }
  const out: Finding[] = [], sha = pin(list), code = bare(list);
  if (!isRecord(pins) || pins[TOOL_LIST] !== sha) {
    out.push(finding('workflow/tool-list', 1, 'the list of tools is not what was last checked.',
      `read your change: does every tool still come, by its own sum? Then set "${TOOL_LIST}": "${sha}" in ${WORKFLOW_PINS}.`));
  }
  if (!code.includes(FETCH) || code.split(/\b(?:curl|wget)\b/).length !== 2) {
    out.push(finding('workflow/unchecked-download', 1, 'a file is fetched past `get`, or `get` no longer checks the sum.',
      'fetch with `get <file> <sha256> <sha256> <url>` only.'));
  }
  const lines = code.split('\n');
  for (const [k, raw] of lines.entries()) {
    const l = raw.trim(), whole = raw.endsWith(' ') ? `${l} ${(lines[k + 1] ?? '').trim()}` : l;
    if (/^get\s/.test(l) && !GET.test(whole)) {
      out.push(finding('workflow/unchecked-download', k + 1, `\`${l.slice(0, 60)}\` names no sum for each kind of machine.`,
        "write it as `get <file> <sha256 arm64> <sha256 amd64> '<url with {arm64|amd64}>'`."));
    }
    const release = /\/releases\/download\/(\S+)/.exec(whole)?.[1];
    if (/^get\s/.test(l) && release !== undefined && !/^(?:[\w-]+\/)?v?\d+\.\d+\.\d+\//.test(release)) {
      out.push(finding('workflow/unpinned-download', k + 1, `${release} is not an exact release.`, 'download a fixed vX.Y.Z release.'));
    }
    for (const p of PACKAGES.exec(l)?.[1]?.split(' ') ?? []) {
      if (!EXACT.test(p)) out.push(finding('workflow/unpinned-download', k + 1, `${p} is not one version.`, 'write name@x.y.z (or name==x.y.z).'));
    }
  }
  out.push(...pinnedDownloads(TOOL_LIST, [{ line: 0, text: code }]));
  for (const j of workflowJobs(workflow)) {
    const runs = j.runs.map((r) => r.text.trim()).filter((t) => t.includes(TOOL_LIST));
    if (runs.some((t) => !RUNS_LIST.test(t))) {
      out.push(finding('workflow/tool-list', 1, `job ${j.name} runs the list in a way that can hide its failure.`,
        `use \`run: bash ${TOOL_LIST} baseline\` or \`integration\`, alone in the step.`));
    }
  }
  return out;
}
