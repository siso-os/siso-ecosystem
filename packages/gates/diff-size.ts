// diff-size: deterministic change-size check over `git diff --numstat` output (skips lockfiles and generated folders).
// Pure: no I/O, no clock, no randomness.

export interface DiffStatRow {
  readonly file: string;
  readonly added: number;
  readonly deleted: number;
}

export interface DiffSizeOptions {
  readonly warnLines?: number;
  readonly maxLines?: number;
}

export interface DiffSizeReport {
  readonly ok: boolean;
  readonly severity: 'ok' | 'warn' | 'fail';
  readonly changedLines: number;
  readonly ignoredFiles: number;
  readonly files: readonly DiffStatRow[];
  readonly message: string;
}

const DEFAULT_WARN_LINES = 400;
const DEFAULT_MAX_LINES = 1000;
const IGNORED = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|\.out\/|dist\/|coverage\/)|\.min\.js$/;

/** Parses `git diff --numstat` output, skipping binary entries (`-\t-`) and generated or lock files. */
export function parseNumstat(output: string): { readonly rows: DiffStatRow[]; readonly ignoredFiles: number } {
  const rows: DiffStatRow[] = [];
  let ignoredFiles = 0;
  for (const line of output.split('\n')) {
    if (line.trim() === '') continue;
    const [addedRaw = '', deletedRaw = '', ...rest] = line.split('\t');
    const file = rest.join('\t').trim();
    if (file === '') continue;
    if (IGNORED.test(file) || addedRaw === '-' || deletedRaw === '-') {
      ignoredFiles += 1;
      continue;
    }
    const added = Number(addedRaw);
    const deleted = Number(deletedRaw);
    if (!Number.isSafeInteger(added) || !Number.isSafeInteger(deleted) || added < 0 || deleted < 0) continue;
    rows.push({ file, added, deleted });
  }
  return { rows, ignoredFiles };
}

/** Checks non-generated changed lines against review sweet spot (warn) and hard cap (fail). */
export function checkDiffSize(numstat: string, opts: DiffSizeOptions = {}): DiffSizeReport {
  const warnLines = opts.warnLines ?? DEFAULT_WARN_LINES;
  const maxLines = opts.maxLines ?? DEFAULT_MAX_LINES;
  const { rows, ignoredFiles } = parseNumstat(numstat);
  const changedLines = rows.reduce((sum, r) => sum + r.added + r.deleted, 0);
  if (changedLines > maxLines) {
    return {
      ok: false,
      severity: 'fail',
      changedLines,
      ignoredFiles,
      files: rows,
      message: `${String(changedLines)} changed lines exceeds maxLines (${String(maxLines)}); split into smaller pull requests`,
    };
  }
  if (changedLines > warnLines) {
    return {
      ok: true,
      severity: 'warn',
      changedLines,
      ignoredFiles,
      files: rows,
      message: `${String(changedLines)} changed lines exceeds review sweet spot (${String(warnLines)})`,
    };
  }
  return {
    ok: true,
    severity: 'ok',
    changedLines,
    ignoredFiles,
    files: rows,
    message: `${String(changedLines)} changed lines within budget`,
  };
}
