// Turns engine config into the scan spec: reads the claims file and the real-creator hash list from the target repo
// once, so the scanner can search for them in the same pass that lexes the code.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ScanSpec } from '../scan/index.ts';
import type { EngineConfig } from './config.ts';
import { readJsonFile } from '../contract/contract.api.ts';

export interface Claim {
  readonly id: string;
  readonly wrong: string;
  readonly truth: string;
  readonly allowed: Readonly<Record<string, number>>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A configured claims file must give the gate something to check: each claim an id and its retired wording as a regex,
 * `wrong` or `pattern` (corpus/RETIRED-CLAIMS.json). A missing file, an empty list or an unreadable claim throws: the
 * loader once skipped every `pattern` claim, so Bedrock's own gate checked 0 of its 22 and passed on nothing.
 */
export function readClaims(root: string, file: string | null): Claim[] {
  if (!file) return [];
  if (!existsSync(join(root, file))) throw new Error(`claims.file ${file} does not exist: the retired-claims gate would check nothing`);
  const doc = readJsonFile(join(root, file));
  const list: unknown[] = isRecord(doc) && Array.isArray(doc['claims']) ? doc['claims'] : Array.isArray(doc) ? doc : [];
  const out: Claim[] = [];
  for (const [i, c] of list.entries()) {
    const wrong = isRecord(c) ? c['wrong'] ?? c['pattern'] : undefined;
    if (!isRecord(c) || typeof c['id'] !== 'string' || typeof wrong !== 'string') throw new Error(`${file} claim ${i + 1}: no id or no wrong/pattern`);
    const allowed: Record<string, number> = {};
    if (isRecord(c['allowed'])) for (const [k, v] of Object.entries(c['allowed'])) if (typeof v === 'number') allowed[k] = v;
    const truth = typeof c['truth'] === 'string' ? c['truth'] : typeof c['reason'] === 'string' ? c['reason'] : '';
    out.push({ id: c['id'], wrong, truth, allowed });
  }
  if (out.length === 0) throw new Error(`claims.file ${file} lists no claims: the retired-claims gate would check nothing`);
  return out;
}

/**
 * A configured list of real people must give secret-scan somebody to look for: a missing file, no `hashes`, an empty list
 * or a value that is no sha256 throws. Each of them once passed a test that named a person, having looked for nobody.
 * A value, and a parse error that quotes the file, is never printed: it may be a name somebody pasted.
 */
function readHashes(root: string, file: string): string[] {
  const list = `secrets.realCreators.listFile ${file}`, nobody = 'the secret-scan gate would look for nobody';
  if (!existsSync(join(root, file))) throw new Error(`${list} does not exist: ${nobody}`);
  let doc: unknown;
  try { doc = readJsonFile(join(root, file)); } catch { throw new Error(`${list} is not valid JSON: ${nobody}`); }
  const hashes = isRecord(doc) ? doc['hashes'] : doc;
  if (!Array.isArray(hashes)) throw new Error(`${list} has no "hashes" list: ${nobody}`);
  if (hashes.length === 0) throw new Error(`${list} lists nobody: add a hash, or take secrets.realCreators out`);
  return hashes.map((h: unknown, i) => {
    if (typeof h === 'string' && /^[0-9a-f]{64}$/.test(h)) return h;
    throw new Error(`${list} hash ${i + 1} is not a sha256 (64 characters, 0-9 and a-f): it would match nobody`);
  });
}

export function buildSpec(root: string, config: EngineConfig, claims: readonly Claim[]): ScanSpec {
  const rc = config.secrets.realCreators;
  return {
    testPattern: config.testPattern,
    bundleBytes: config.bundleBytes,
    maxTextBytes: config.maxTextBytes,
    pureGlobs: config.layout.pureGlobs,
    keepTextKinds: ['sql'],
    money: config.money,
    roles: config.roles,
    flaky: { fakeClockMarkers: config.audit.fakeClockMarkers, sleepMinMs: config.audit.sleepMinMs },
    claims: claims.map((c) => ({ id: c.id, wrong: c.wrong })),
    claimSkip: [...(config.claims.file ? [config.claims.file] : []), ...config.claims.skip],
    secrets: {
      allowMarker: config.secrets.allowMarker,
      realCreators: rc ? { salt: rc.salt, hashes: readHashes(root, rc.listFile), allFiles: config.secrets.allFiles } : null,
    },
  };
}

/** Files frozen by config: globs plus every file named in a lock list (`<id> <file>:<line> <anchor>` per line). */
export function frozenFiles(root: string, config: EngineConfig): Set<string> {
  const out = new Set<string>();
  for (const list of config.frozen.lockLists) {
    if (!existsSync(join(root, list))) continue;
    for (const line of readFileSync(join(root, list), 'utf8').split('\n')) {
      if (!line.trim() || line.trimStart().startsWith('#')) continue;
      const ref = line.trim().split(/\s+/)[1];
      if (ref) out.add(ref.replace(/:\d+$/, ''));
    }
  }
  return out;
}
