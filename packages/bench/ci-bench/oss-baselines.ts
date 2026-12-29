// SPDX-License-Identifier: MIT

export interface OssBaseline {
  repo: string;
  /** Default-branch commit whose workflows and tests the smells were read from. */
  commit: string;
  source: string;
  measuredAt: string;
  archived: boolean;
  runs: number;
  smellCount: number;
  computeP50Sec: number | null;
  queueWaitP50Sec: number | null;
}

/** Nothing here is quoted from a blog or estimated. Every row came out of this tool, and this measures one again:
 *  `git clone --depth 1 https://github.com/<repo>` then
 *  `node bin/siso.ts ci-bench --repo <clone> --actions-repo <repo> --actions-limit 100 --json`.
 *  Actions keep moving, so a later run reads other jobs and gives other numbers. */
export const OSS_METHOD =
  'Each leader is the latest 100 GitHub Actions runs on the measured date, read by this tool. p50 is the middle job across every workflow, ' +
  'short jobs included, so it compares job time and queueing, not equal work.';

const actions = (repo: string) => `https://api.github.com/repos/${repo}/actions/runs`;

export const OSS_BASELINES: readonly OssBaseline[] = [
  {
    repo: 'astral-sh/ruff',
    commit: 'a9021780829f902e04e3ab0f1991c66e1f09c220',
    source: actions('astral-sh/ruff'),
    measuredAt: '2026-12-29T18:34:05Z',
    archived: false,
    runs: 100,
    smellCount: 15,
    computeP50Sec: 86,
    queueWaitP50Sec: 3,
  },
  {
    repo: 'vitest-dev/vitest',
    commit: '93f993669201a2ced368aed2bfb127ac60311fde',
    source: actions('vitest-dev/vitest'),
    measuredAt: '2026-12-29T18:34:56Z',
    archived: false,
    runs: 100,
    smellCount: 9,
    computeP50Sec: 211,
    queueWaitP50Sec: 8,
  },
  {
    repo: 'vercel/turborepo',
    commit: '680c0fc5bbe12a81c9f26c869d6fd7001f68d711',
    source: actions('vercel/turborepo'),
    measuredAt: '2026-12-29T18:34:23Z',
    archived: false,
    runs: 100,
    smellCount: 23,
    computeP50Sec: 255,
    queueWaitP50Sec: 2,
  },
  {
    repo: 'pytest-dev/pytest',
    commit: '36b0be6509f254366dddf87de732e7c6b92e90af',
    source: actions('pytest-dev/pytest'),
    measuredAt: '2026-12-29T18:33:33Z',
    archived: false,
    runs: 100,
    smellCount: 7,
    computeP50Sec: 145,
    queueWaitP50Sec: 56,
  },
  {
    repo: 'sharkdp/hyperfine',
    commit: 'c5161524980522320c7d3425e714cc0965a869a5',
    source: actions('sharkdp/hyperfine'),
    measuredAt: '2026-12-29T18:33:33Z',
    archived: false,
    runs: 100,
    smellCount: 4,
    computeP50Sec: 110,
    queueWaitP50Sec: 2,
  },
  {
    repo: 'microsoft/typescript-go',
    commit: '89d5d5b2849a0db0957065889ca58536fa6d2e4a',
    source: actions('microsoft/typescript-go'),
    measuredAt: '2026-12-29T18:34:32Z',
    archived: true,
    runs: 100,
    smellCount: 5,
    computeP50Sec: 514,
    queueWaitP50Sec: 64,
  },
];
