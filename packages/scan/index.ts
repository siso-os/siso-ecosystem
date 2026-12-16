// The scanner's front door: one walk, one read, one lex, every fact a gate needs.
export { scan } from './scan.ts';
export type { ScanOptions, ScanResult } from './scan.ts';
export type { Fact, FileFacts, ImportRef, ScanSpec } from './facts.ts';
export type { Resolved } from './resolve.ts';
export { globMatcher } from './glob.ts';
export { lexJs, lexSql } from './lex.ts';
export { wordsOf } from './extract.ts';
