// Builds test repos on disk. The clean repo lives in fixtures/clean-repo as `*.tpl` files (so neither the test runner
// nor a grader walking this pack mistakes them for real code); lock files are computed from the content at build time.
import { createHash, createPrivateKey, createPublicKey, sign as edSign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inputsDigest, isRecord, receiptPayload } from '../kit/index.ts';

export type Files = Readonly<Record<string, string>>;
export type Plant = (files: Files) => Files;

const TREE = fileURLToPath(new URL('./clean-repo', import.meta.url));
const LOCKED_VAULT = /^specs\/(?:conformance|flows|scars)\//;

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function readTree(dir: string, out: Record<string, string>): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name);
    if (e.isDirectory()) readTree(abs, out);
    else if (e.name.endsWith('.tpl')) out[relative(TREE, abs).split(sep).join('/').slice(0, -4)] = readFileSync(abs, 'utf8');
  }
}

/** Adds kit.lock, specs/LOCK.sha256 and the UI anchor lock, each hashed from the files as they are now. */
function withLocks(files: Files): Files {
  const lockLines = Object.keys(files).filter((p) => LOCKED_VAULT.test(p)).toSorted().map((p) => `${sha(files[p] ?? '')}  ${p.slice('specs/'.length)}`);
  const kit = { schema: 'kit-lock/1', files: { 'tools/kit-hook.bash': sha(files['tools/kit-hook.bash'] ?? '') } };
  const anchors = { 'packages/web/ui/OrdersView.tsx': sha(files['packages/web/ui/OrdersView.tsx'] ?? '') };
  return {
    ...files,
    'specs/LOCK.sha256': `${lockLines.join('\n')}\n`,
    'kit.lock': `${JSON.stringify(kit, null, 2)}\n`,
    'packages/web/ui-anchors.json': `${JSON.stringify(anchors, null, 2)}\n`,
  };
}

/** A fixed test-only Ed25519 key (PKCS8 DER prefix + a constant 32-byte seed): never a real signer. */
const TEST_SIGNER = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]), format: 'der', type: 'pkcs8' });
export const SIGNED_RECEIPTS: readonly string[] = ['receipts/mutation-receipt.json'];

/** Binds each signed receipt to its `inputs` (inputsSha256), signs it, and commits the public half as the trust anchor. */
export function signReceipts(files: Files, key: KeyObject = TEST_SIGNER): Files {
  const out: Record<string, string> = { ...files };
  for (const rel of SIGNED_RECEIPTS) {
    const text = files[rel];
    if (text === undefined) continue;
    const data: unknown = JSON.parse(text);
    if (!isRecord(data) || !Array.isArray(data['inputs'])) continue;
    const inputs = data['inputs'].filter((x): x is string => typeof x === 'string');
    const digest = inputsDigest(inputs, (p) => files[p] ?? null);
    if (digest === null) throw new Error(`fixture: an input of ${rel} is missing`);
    const body = { ...data, inputsSha256: digest };
    out[rel] = `${JSON.stringify({ ...body, sig: edSign(null, Buffer.from(receiptPayload(body)), key).toString('base64') })}\n`;
  }
  const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
  out['receipt-signer.json'] = `${JSON.stringify({ schema: 'siso.proof-signer/1', alg: 'ed25519', publicKey }, null, 2)}\n`;
  return out;
}

export function cleanFiles(): Files {
  const out: Record<string, string> = {};
  readTree(TREE, out);
  return signReceipts(withLocks(out));
}

export function writeRepo(files: Files): string {
  const root = mkdtempSync(join(tmpdir(), 'grade100-'));
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  return root;
}

export function removeRepo(root: string): void {
  rmSync(root, { recursive: true, force: true });
}

export function add(path: string, text: string): Plant {
  return (files) => ({ ...files, [path]: text });
}

export function drop(...paths: readonly string[]): Plant {
  return (files) => Object.fromEntries(Object.entries(files).filter(([p]) => !paths.includes(p)));
}

/** Replaces every `from` in `path`; throws when `from` is absent so a plant can never silently do nothing. */
export function swap(path: string, from: string, to: string): Plant {
  return (files) => {
    const text = files[path];
    if (text === undefined || !text.includes(from)) throw new Error(`plant: ${JSON.stringify(from)} not in ${path}`);
    return { ...files, [path]: text.split(from).join(to) };
  };
}

export function chain(...plants: readonly Plant[]): Plant {
  return (files) => plants.reduce((f, p) => p(f), files);
}

/** A line repeated into a body of `n` lines. */
export function lines(n: number, make: (i: number) => string): string {
  return Array.from({ length: n }, (_, i) => make(i)).join('\n');
}
