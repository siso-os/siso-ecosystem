// A planted mutant dies only to a test assertion: a module that will not load, a missing tool or file, a timeout or a
// crash is no kill (the mutant may be harmless and nothing proved it caught). siso-ach-mutate and prove-anti-forge
// classify with these, so the two provers agree on what a kill is.
export const INFRA_FAILURE =
  /SyntaxError|ERR_MODULE_NOT_FOUND|Cannot find module|ERR_UNKNOWN_FILE_EXTENSION|ERR_REQUIRE_ESM|\bENOENT\b|\bEACCES\b|command not found/;
export const ASSERTION_FAILURE = /AssertionError|ERR_ASSERTION|^\s*not ok \d+/m;
/** A verifier's full output (not its kept TAP) shows an assertion failure and no infrastructure failure. */
export const killedByAssertion = (out: string): boolean => !INFRA_FAILURE.test(out) && ASSERTION_FAILURE.test(out);
