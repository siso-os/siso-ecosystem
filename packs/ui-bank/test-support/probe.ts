import { execFileSync } from "node:child_process";

/** Ask Node's parser to check the entire browser expression without executing it. */
export function checkProbeSyntax(source: string): void {
  execFileSync(process.execPath, ["--check", "--input-type=commonjs"], { input: "(" + source + ");", stdio: "pipe" });
}
