// The lint slice's front door: the type check that keeps what it learned, and the proof that both compilers agree.
export { fastTypecheck, findCompilers, verifyParity } from './fast-typecheck.ts';
export type { Compiler, CompilerKind, Diagnostic, Memory, TypecheckOptions, TypecheckParity, TypecheckResult } from './fast-typecheck.ts';
