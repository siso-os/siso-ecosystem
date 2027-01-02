// One record shape for every row the knowledge base knows, hot (the repo's registries) or cold (the vault).
// A dead end carries why it died and what reopens it; its handles are the names a new proposal is matched against.
export type Section = 'dead' | 'adopted' | 'radar' | 'assumption' | 'corpus' | 'gq';
export const SECTIONS: readonly Section[] = ['dead', 'adopted', 'radar', 'assumption', 'corpus', 'gq'];
export const HEADINGS: Readonly<Record<Section, string>> = {
  dead: 'DEAD ENDS: tombstoned, retired, rejected or falsified (do not re-propose without the reopen evidence)',
  adopted: 'ADOPTED / STACK', radar: 'RADAR CANDIDATES', assumption: 'ASSUMPTIONS', corpus: 'CORPUS', gq: 'GOD-QUESTIONS',
};

export interface KbRecord {
  readonly section: Section; readonly tier: 'hot' | 'cold'; readonly ref: string; readonly title: string; readonly status: string;
  readonly why: string; readonly reopen: string; readonly handles: readonly string[]; readonly pattern: string | null; readonly text: string;
}
export interface Review { readonly ref: string; readonly reviewBy: string }

/** Lowercase words joined by single spaces, padded so a phrase match is a whole-word match. */
export const norm = (s: string): string => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;

/** The name a long STACK pick or radar name goes by: the text before its first qualifier. */
export const head = (s: string): string => s.split(/\s+(?:\(|as\s|for\s|with\s|-\s|\+\s)|[,:;]/)[0]?.trim() ?? s;

export function record(
  r: Omit<KbRecord, 'text' | 'handles' | 'pattern' | 'reopen'> & { raw: unknown; handles?: readonly string[]; pattern?: string | null; reopen?: string },
): KbRecord {
  const { raw, ...rest } = r;
  return {
    ...rest, reopen: r.reopen ?? '',
    handles: (r.handles ?? []).map(norm).filter((h) => h.trim().length >= 3),
    pattern: r.pattern ?? null, text: `${r.ref}\n${JSON.stringify(raw)}`.toLowerCase(),
  };
}

export const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
