// SPDX-License-Identifier: MIT
// One 0 to 100 score for a CI setup: do its tests catch faults, how much do they run, how long is the wait, how clean is it.
import { isRecord, parseJson } from '../../contract/contract.api.ts';

const WEIGHTS = { mutationKillRate: 0.35, coveragePct: 0.25, leadTimeMin: 0.25, hygiene: 0.15 } as const;
export type PowerPart = keyof typeof WEIGHTS;
const PARTS = ['mutationKillRate', 'coveragePct', 'leadTimeMin', 'hygiene'] as const satisfies readonly PowerPart[];

export interface PowerScoreInput {
  /** Percent of planted faults the tests caught. Null means nobody measured it. */
  readonly mutationKillRate: number | null;
  readonly coveragePct: number | null;
  readonly leadTimeMin: number | null;
  readonly smellCount: number;
  readonly zeroAssertions: number;
  readonly flakeRatePct: number | null;
}
export interface PowerScore {
  readonly value: number;
  /** `partial` means the weights were shared out over what was measured, so it only compares with a score of the same parts. */
  readonly status: 'complete' | 'partial';
  readonly missing: readonly PowerPart[];
  readonly parts: Readonly<Record<PowerPart, number | null>>;
}

const clamp = (n: number) => Math.min(100, Math.max(0, n));
const round = (n: number) => Math.round(n * 10) / 10;

export function computePowerScore(input: PowerScoreInput): PowerScore {
  for (const [name, n] of Object.entries(input)) {
    if (n !== null && (!Number.isFinite(n) || n < 0)) throw new RangeError(`expected ${name} to be null or a number from 0`);
  }
  const { mutationKillRate, coveragePct, leadTimeMin, smellCount, zeroAssertions, flakeRatePct } = input;
  if ((mutationKillRate ?? 0) > 100 || (coveragePct ?? 0) > 100) throw new RangeError('expected a percentage up to 100');
  const parts = {
    mutationKillRate,
    coveragePct,
    // No wait scores 100, 5 minutes 56, 15 minutes 33 and an hour 0.
    leadTimeMin: leadTimeMin === null ? null : clamp(100 * (1 - Math.log10(1 + leadTimeMin) / Math.log10(61))),
    hygiene: Math.max(0, 100 - Math.min(40, smellCount * 4 + zeroAssertions * 2 + (flakeRatePct ?? 0) * 1.5)),
  };
  let sum = 0, weight = 0;
  for (const part of PARTS) {
    const score = parts[part];
    if (score === null) continue;
    sum += score * WEIGHTS[part];
    weight += WEIGHTS[part];
  }
  const missing = PARTS.filter((part) => parts[part] === null);
  return {
    value: round(sum / weight), status: missing.length ? 'partial' : 'complete', missing,
    parts: {
      mutationKillRate: mutationKillRate === null ? null : round(mutationKillRate),
      coveragePct: coveragePct === null ? null : round(coveragePct),
      leadTimeMin: parts.leadTimeMin === null ? null : round(parts.leadTimeMin),
      hygiene: round(parts.hygiene),
    },
  };
}

const percent = (n: unknown): number | null => (typeof n === 'number' && n >= 0 && n <= 100 ? n : null);
const share = (hit: number, all: number) => (all > 0 && hit <= all ? (100 * hit) / all : null);

/** Line coverage from an Istanbul `coverage-summary.json` or an `lcov.info`. Null when it holds no measured line. */
export function parseCoverage(text: string): number | null {
  if (text.trimStart().startsWith('{')) {
    const total = record(record(parseJson(text))['total']);
    return percent(record(total['lines'])['pct']); // Istanbul writes "Unknown" when nothing ran
  }
  let found = 0, hit = 0;
  for (const file of text.split('end_of_record')) {
    const lines = [...file.matchAll(/^DA:\d+,(\d+)/gm)];
    const said = (key: 'LF' | 'LH') => new RegExp(`^${key}:(\\d+)\\s*$`, 'm').exec(file)?.[1];
    found += Number(said('LF') ?? lines.length);
    hit += Number(said('LH') ?? lines.filter((line) => Number(line[1]) > 0).length);
  }
  return share(hit, found);
}

/** Kill rate from `{ "killRatePct": 87.5 }`, as `--audit-test-value` reports it, or from a Stryker mutation report. */
export function parseMutationSummary(text: string): number | null {
  const report = record(parseJson(text));
  if ('killRatePct' in report) return percent(report['killRatePct']);
  let caught = 0, all = 0;
  for (const file of Object.values(record(report['files']))) {
    const mutants = record(file)['mutants'];
    for (const mutant of Array.isArray(mutants) ? mutants : []) {
      const status = record(mutant)['status'];
      if (status === 'Killed' || status === 'Timeout') caught++;
      if (status === 'Killed' || status === 'Timeout' || status === 'Survived' || status === 'NoCoverage') all++;
    }
  }
  return share(caught, all);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}
