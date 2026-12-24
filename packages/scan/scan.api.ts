// The scanner's second door: offset and line helpers for callers that lex text themselves.
export { blank, lexJs, lineAt, lineStarts } from './lex.ts';
export type { Lexed, LexedJs, Spans } from './lex.ts';
export { walk } from './walk.ts';
export { lintText } from './unsourced.ts';
export type { Finding as UnsourcedFinding, Retired } from './unsourced.ts';
export { NO_WORDS, NoEngine, pass } from './pass.ts';
export type { Ask, Hit, Said } from './pass.ts';
