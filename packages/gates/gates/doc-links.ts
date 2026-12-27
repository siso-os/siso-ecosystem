// doc-links: a relative link in a markdown file names a file or directory that exists. Fenced code and inline code are
// not read. A target counts as present when it is on disk or, in a sparse checkout, tracked by git (so a file the
// checkout left out is not called broken). Links that leave the repo are reported as warnings.
import { posix } from 'node:path';
import { globMatcher } from '../../scan/index.ts';
import { finder } from '../types.ts';
import type { Finding, Gate } from '../types.ts';

// A link with a bad percent-escape is checked as written, so decodeURI's URIError means "keep it".
const decodeOrKeep = (target: string): string => {
  if (!target.includes('%')) return target;
  try { return decodeURI(target); } catch { return target; }
};

const ID = 'doc-links';
const SEE = 'packages/gates/gates/doc-links.ts';

const dirsOf = (paths: Iterable<string>): Set<string> => {
  const out = new Set<string>();
  for (const p of paths) {
    let d = posix.dirname(p);
    while (d !== '.' && !out.has(d)) {
      out.add(d);
      d = posix.dirname(d);
    }
  }
  return out;
};

export const docLinks: Gate = {
  id: ID,
  see: SEE,
  run(ctx) {
    const find = finder(ID, SEE);
    const skip = globMatcher(ctx.config.docLinks.skip);
    const listed = new Set(ctx.scan.listed);
    const dirs = dirsOf(listed);
    const tracked = ctx.tracked;
    let trackedDirs: Set<string> | undefined;
    const findings: Finding[] = [];
    let links = 0;
    for (const f of ctx.scan.files) {
      if (f.kind !== 'markdown' || !f.links.length || skip(f.path)) continue;
      const fromDir = posix.dirname(f.path);
      for (const l of f.links) {
        links++;
        const hash = l.target.indexOf('#');
        const beforeHash = hash < 0 ? l.target : l.target.slice(0, hash);
        const q = beforeHash.indexOf('?');
        const target = decodeOrKeep(q < 0 ? beforeHash : beforeHash.slice(0, q));
        if (!target) continue;
        const path = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join(fromDir, target)).replace(/\/$/, '');
        if (path.startsWith('../') || path === '..') {
          findings.push(find({ rule: 'doc-links/outside-repo', file: f.path, line: l.line, severity: 'warn', message: `link leaves the repo: ${l.target}`,
            fix: 'Link inside the repo, or use a full URL for an outside page.' }));
          continue;
        }
        if (path === '.' || listed.has(path) || dirs.has(path) || tracked?.has(path)) continue;
        if (tracked) {
          if (!trackedDirs) trackedDirs = dirsOf(tracked);
          if (trackedDirs.has(path)) continue;
        }
        findings.push(find({ rule: 'doc-links/broken', file: f.path, line: l.line, message: `link target does not exist: ${l.target}`,
          fix: 'Point the link at the file as it is now named, or remove it.' }));
      }
    }
    return { findings, metrics: { links, tracked: tracked ? tracked.size : null } };
  },
};
