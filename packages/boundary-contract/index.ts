// The door of boundary-contract: the server's alert kinds against what the screen says about them. In a repo's own test:
//   import { assertBoundary } from '@siso/ecosystem/boundary-contract';
//   test('every alert has an honest remedy', () => {
//     assertBoundary({ catalog: ALERT_KINDS, resolve: resolveUiRemedy, sanitize: toUserText });
//   });
import { checkBoundaryRemedies, checkSanitizer, type AlertKind, type BoundaryFinding, type CopyOptions, type RemedyResolver } from './remedies.ts';
import { checkNoShadowParsers, type ShadowOptions, type SourceText } from './shadow-parsers.ts';

export {
  OWNER_CLASSES, RAW_ERRORS, checkBoundaryRemedies, checkSanitizer, checkUserSafeCopy, retryClaim,
} from './remedies.ts';
export type { AlertKind, BoundaryFinding, BoundaryRule, CopyOptions, OwnerClass, RemedyResolver, UiRemedy } from './remedies.ts';
export { checkNoShadowParsers } from './shadow-parsers.ts';
export type { ShadowOptions, SourceText } from './shadow-parsers.ts';

/** Classes of failure this package answers (packages/scar-promote reads it). */
export const BOUNDARY_CLASSES: readonly string[] = ['false-retry-copy', 'missing-ui-remedy', 'unsafe-user-copy', 'shadow-error-parser'];

export interface Boundary extends CopyOptions {
  readonly catalog: readonly AlertKind[];
  readonly resolve: RemedyResolver;
  /** Turns a raw error into what a user reads. */
  readonly sanitize?: (raw: string) => string;
  /** The client's source files, to find shadow parsers. */
  readonly sources?: ShadowOptions & { readonly files: readonly SourceText[] };
}
export function checkBoundary(b: Boundary): BoundaryFinding[] {
  return [
    ...checkBoundaryRemedies(b.catalog, b.resolve, b),
    ...(b.sanitize === undefined ? [] : checkSanitizer(b.sanitize, undefined, b)),
    ...(b.sources === undefined ? [] : checkNoShadowParsers(b.sources.files, b.catalog, b.sources)),
  ];
}
/** Throws one error that names every finding. */
export function assertBoundary(b: Boundary): void {
  const found = checkBoundary(b);
  if (found.length > 0) throw new Error(`boundary: ${found.length} wrong\n${found.map((f) => `  ${f.rule} ${f.where}: ${f.message}`).join('\n')}`);
}
