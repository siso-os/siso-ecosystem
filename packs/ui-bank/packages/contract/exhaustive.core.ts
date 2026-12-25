/** Keep switches exhaustive at compile time and reject unknown variants from JavaScript callers. */
export function assertNever(_variant: never): never {
  throw new TypeError("Unexpected variant");
}
