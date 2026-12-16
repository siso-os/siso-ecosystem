// Status precedence: offline beats stale beats live, whatever order the words arrive in.
import { assertNever } from './money.ts';

export type Status = 'live' | 'stale' | 'offline';

const RANK: Readonly<Record<Status, number>> = { live: 0, stale: 1, offline: 2 };

function isStatus(word: string): word is Status {
  return word === 'live' || word === 'stale' || word === 'offline';
}

export function parseStatus(raw: string): Status {
  const words = raw.toLowerCase().split(/[\s,]+/).filter(isStatus);
  return words.reduce<Status>((best, w) => (RANK[w] > RANK[best] ? w : best), 'live');
}

export function describeStatus(s: Status): string {
  switch (s) {
    case 'live':
      return 'streaming';
    case 'stale':
      return 'no recent frames';
    case 'offline':
      return 'not streaming';
    default:
      return assertNever(s);
  }
}
