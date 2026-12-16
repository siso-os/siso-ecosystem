// Finds the ast-grep binary without installing anything: $AST_GREP_BIN, the repo's pinned node_modules/.bin/ast-grep,
// then `ast-grep` / `sg` on PATH. Fails closed: no runnable binary throws, so the rule proof never silently degrades
// to a structure-only check.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO_BIN = fileURLToPath(new URL('../../../node_modules/.bin/ast-grep', import.meta.url));

export function findAstGrep(
  env: Readonly<Record<string, string | undefined>> = process.env, repoBin = REPO_BIN, onPath: readonly string[] = ['ast-grep', 'sg'],
): string {
  const candidates = [env['AST_GREP_BIN'] ?? '', existsSync(repoBin) ? repoBin : '', ...onPath].filter((c) => c !== '');
  const bin = candidates.find((c) => {
    const r = spawnSync(c, ['--version'], { encoding: 'utf8' });
    return r.status === 0 && /ast-grep/i.test(r.stdout);
  });
  if (bin === undefined) throw new Error(`ast-grep not found (tried ${candidates.join(', ')}): run npm ci or set AST_GREP_BIN`);
  return bin;
}
