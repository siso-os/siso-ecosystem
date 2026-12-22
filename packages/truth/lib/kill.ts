// A planted mutant dies only to a test assertion: a module that will not load, a missing tool or file, a timeout or a
// crash is no kill (the mutant may be harmless and nothing proved it caught). siso-ach-mutate and prove-anti-forge
// classify with these, so the two provers agree on what a kill is.
const LOAD_FAILURE = /SyntaxError|ERR_MODULE_NOT_FOUND|Cannot find module|ERR_UNKNOWN_FILE_EXTENSION|ERR_REQUIRE_ESM|command not found/;
export const INFRA_FAILURE = new RegExp(`${LOAD_FAILURE.source}|\\bENOENT\\b|\\bEACCES\\b`);
export const ASSERTION_FAILURE = /AssertionError|ERR_ASSERTION|^\s*not ok \d+/m;
/** A failed test's own report says it failed on an assertion: by its code or name field, never by a word in a message or a
 *  stack. Comparing a value that holds a function, Node cannot pass the error between processes whole: the report then has the
 *  comparison and neither a name nor a stack, which every other error keeps. */
const asserted = (report: string, pad: string): boolean => {
  const has = (field: string): boolean => `\n${report}\n`.includes(`\n${pad}  ${field}`);
  return has("code: 'ERR_ASSERTION'\n") || has("name: 'AssertionError'\n")
    || (/^\s*\+ actual - expected$/m.test(report) && !has('name: ') && !has('stack: '));
};
/** One failed test in TAP: its `not ok` line, then its report up to the `...` at the report's own indent. */
const FAILED_TEST = /^( *)not ok \d+[^\n]*\n\1 {2}---\n([^]*?)\n\1 {2}\.\.\.$/gm;
/** A finished test failed on an assertion and its own report names no missing file. Output that comes later cannot undo
 *  it, so a run stopped here and a run read to its end get the same verdict: another test the same fault sent to a file
 *  that is not there (ENOENT) used to turn the kill into an ERROR, or not, by how the pipe was cut. */
export const failedOnAssertion = (out: string): boolean => !LOAD_FAILURE.test(out)
  && [...out.matchAll(FAILED_TEST)].some(([, pad = '', report = '']) => asserted(report, pad) && !INFRA_FAILURE.test(report));
/** Why a kill counts. A broken import or a missing name turns any test red, so a caller asking what a guard noticed takes only the first. */
export const ON_ASSERTION = 'a test assertion failed';
const NO_ASSERTION = 'a test crashed; no assertion failed';
export const killReason = (out: string): string =>
  ([...out.matchAll(FAILED_TEST)].some(([, pad = '', report = '']) => asserted(report, pad)) ? ON_ASSERTION : NO_ASSERTION);
/** A verifier's full output (not its kept TAP) shows a test that failed on an assertion, or a failure and nothing missing. */
export const killedByAssertion = (out: string): boolean =>
  failedOnAssertion(out) || (!INFRA_FAILURE.test(out) && ASSERTION_FAILURE.test(out));
