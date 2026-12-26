// SPDX-License-Identifier: MIT
// Weight dimension: dependency footprint, transitive lock bloat, client-shipped file count, and oversized blobs.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Facts } from '../../code-grader/index.ts';
import { isRecord } from '../../contract/contract.api.ts';
import { clamp100, mkDim, mkFinding, mkHit, mkPartner, safeParseJson, safeReadUtf8, SECRET_SKIP_FILES } from './types.ts';
import type { DimensionFinding, DimensionScore } from './types.ts';

const BLOB_LIMIT_BYTES = 2_097_152;

function inspectPackageDeps(pkgPath: string, findings: DimensionFinding[]): { readonly prodDeps: number; readonly devDeps: number; readonly penalty: number } {
  const raw = safeReadUtf8(pkgPath);
  if (raw === null) return { prodDeps: 0, devDeps: 0, penalty: 0 };
  const parsed = safeParseJson(raw);
  if (!parsed.ok || !isRecord(parsed.value)) {
    findings.push(mkFinding('weight:invalid-package-json', 'high', 'package.json could not be parsed.',
      'Fix JSON syntax errors in package.json.', 1, 15, [mkHit('package.json', 1, 'invalid JSON')]));
    return { prodDeps: 0, devDeps: 0, penalty: 15 };
  }
  const prodDeps = isRecord(parsed.value['dependencies']) ? Object.keys(parsed.value['dependencies']).length : 0;
  const devDeps = isRecord(parsed.value['devDependencies']) ? Object.keys(parsed.value['devDependencies']).length : 0;
  let penalty = 0;
  if (prodDeps > 10) {
    penalty = prodDeps <= 25 ? prodDeps - 10 : Math.min(35, 15 + Math.ceil((prodDeps - 25) * 0.8));
    const hits = [mkHit('package.json', 1, `dependencies=${prodDeps}`)];
    findings.push(mkFinding('weight:prod-dep-count', prodDeps > 25 ? 'high' : 'medium',
      `${prodDeps} direct production dependencies declared in package.json.`,
      'Trim unused runtime dependencies or replace small helpers with Node stdlib.', prodDeps, penalty, hits));
  }
  return { prodDeps, devDeps, penalty };
}

function inspectLockDeps(lockPath: string, findings: DimensionFinding[]): {
  readonly transitiveTotal: number; readonly transitiveProd: number; readonly unlicensedProd: number; readonly penalty: number;
} {
  let transitiveTotal = 0;
  let transitiveProd = 0;
  let unlicensedProd = 0;
  const lockText = safeReadUtf8(lockPath);
  if (lockText !== null) {
    const parsed = safeParseJson(lockText);
    if (parsed.ok && isRecord(parsed.value) && isRecord(parsed.value['packages'])) {
      for (const [k, v] of Object.entries(parsed.value['packages'])) {
        if (k === '' || !isRecord(v)) continue;
        transitiveTotal += 1;
        if (v['dev'] !== true) {
          transitiveProd += 1;
          if (typeof v['license'] !== 'string' || v['license'].trim() === '') unlicensedProd += 1;
        }
      }
    }
  }
  let penalty = 0;
  if (transitiveProd > 50) {
    const p = Math.min(25, Math.ceil((transitiveProd - 50) / 10));
    penalty += p;
    findings.push(mkFinding('weight:transitive-prod-bloat', 'medium', `${transitiveProd} transitive production packages in package-lock.json.`,
      'Audit heavy transitive subtrees and prune unnecessary runtime dependencies.', transitiveProd, p,
      [mkHit('package-lock.json', 1, `transitiveProd=${transitiveProd}`)]));
  }
  if (unlicensedProd > 0) {
    const p = Math.min(15, unlicensedProd * 3);
    penalty += p;
    findings.push(mkFinding('weight:unlicensed-transitive', 'medium', `${unlicensedProd} transitive production package(s) lack a declared SPDX license.`,
      'Verify or replace unlicensed transitive production dependencies.', unlicensedProd, p,
      [mkHit('package-lock.json', 1, `unlicensedProd=${unlicensedProd}`)]));
  }
  return { transitiveTotal, transitiveProd, unlicensedProd, penalty };
}

function inspectArtifactManifest(manifestPath: string, facts: Facts, findings: DimensionFinding[]): {
  readonly shippedEntries: number; readonly shippedFiles: number; readonly manifestMisclassified: number; readonly penalty: number;
} {
  const raw = safeReadUtf8(manifestPath);
  if (raw === null) return { shippedEntries: 0, shippedFiles: 0, manifestMisclassified: 0, penalty: 0 };
  let shippedEntries = 0;
  let shippedFiles = 0;
  let manifestMisclassified = 0;
  const parsed = safeParseJson(raw);
  if (parsed.ok && isRecord(parsed.value) && isRecord(parsed.value['entries'])) {
    const nonShipping = new Set(Array.isArray(parsed.value['nonShippingBuckets'])
      ? parsed.value['nonShippingBuckets'].filter((x): x is string => typeof x === 'string') : []);
    const prefixes: string[] = [];
    for (const [dir, meta] of Object.entries(parsed.value['entries'])) {
      if (!isRecord(meta) || meta['shipsToClients'] !== true) continue;
      shippedEntries += 1;
      prefixes.push(`${dir}/`);
      if (typeof meta['bucket'] === 'string' && nonShipping.has(meta['bucket'])) manifestMisclassified += 1;
    }
    shippedFiles = facts.files.filter((f) => prefixes.some((p) => f.rel.startsWith(p))).length;
  }
  let penalty = 0;
  if (manifestMisclassified > 0) {
    penalty = 25;
    findings.push(mkFinding('weight:manifest-nonshipping-leak', 'high', `${manifestMisclassified} non-shipping bucket entry(s) marked shipsToClients: true.`,
      'Set shipsToClients: false for lab/archive/extract buckets in artifacts.manifest.json.', manifestMisclassified, penalty,
      [mkHit('artifacts.manifest.json', 1, `misclassified=${manifestMisclassified}`)]));
  } else if (shippedFiles > 1000) {
    penalty = 8;
    findings.push(mkFinding('weight:client-ship-bloat', 'low',
      `${shippedFiles} files across ${shippedEntries} client-shipped packages in artifacts.manifest.json.`,
      'Split runtime bedrock-parts from developer check tools so client bundles stay minimal.', shippedFiles, penalty,
      [mkHit('artifacts.manifest.json', 1, `shippedFiles=${shippedFiles}`)]));
  }
  return { shippedEntries, shippedFiles, manifestMisclassified, penalty };
}

function inspectOversizedBlobs(facts: Facts, findings: DimensionFinding[]): { readonly count: number; readonly penalty: number } {
  const oversized = facts.files.filter((f) => f.kind !== 'fixture' && !SECRET_SKIP_FILES.test(f.rel) && f.bytes > BLOB_LIMIT_BYTES);
  if (oversized.length === 0) return { count: 0, penalty: 0 };
  const penalty = Math.min(25, oversized.length * 10);
  const samples = oversized.slice(0, 5).map((f) => mkHit(f.rel, 1, `${Math.round(f.bytes / 1024)} KiB`));
  findings.push(mkFinding('weight:oversized-blobs', 'high', `${oversized.length} file(s) exceed the 2 MiB blob cap.`,
    'Remove committed build outputs or large blobs from the repository.', oversized.length, penalty, samples));
  return { count: oversized.length, penalty };
}

export function scoreWeight(root: string, facts: Facts): DimensionScore {
  const pkgPath = join(root, 'package.json');
  const lockPath = join(root, 'package-lock.json');
  const manifestPath = join(root, 'artifacts.manifest.json');
  const hasManifest = existsSync(manifestPath);
  if (!existsSync(pkgPath) && !existsSync(lockPath) && !hasManifest && facts.files.length === 0) {
    return mkDim('weight', 'Dependency & Bundle Weight', 'UNMEASURED', null, 'No package manifests or files present',
      mkPartner('transitive-and-ship-budget', 'empty repo', true, 'Nothing to measure.'), [],
      { prodDeps: 0, devDeps: 0, transitiveTotal: 0, shippedFiles: 0 });
  }
  const findings: DimensionFinding[] = [];
  const pkg = inspectPackageDeps(pkgPath, findings);
  const lock = inspectLockDeps(lockPath, findings);
  const man = inspectArtifactManifest(manifestPath, facts, findings);
  const blobs = inspectOversizedBlobs(facts, findings);
  const score = clamp100(100 - (pkg.penalty + lock.penalty + man.penalty + blobs.penalty));
  const partnerOk = blobs.count === 0 && lock.unlicensedProd === 0 && man.manifestMisclassified === 0;
  const summary = `prodDeps=${pkg.prodDeps}, devDeps=${pkg.devDeps}, transitive=${lock.transitiveTotal}`
    + (hasManifest ? `, shippedFiles=${man.shippedFiles}` : '');
  const p = mkPartner('transitive-and-ship-budget',
    `prod=${pkg.prodDeps}, transitiveProd=${lock.transitiveProd}, unlicensed=${lock.unlicensedProd}, >2MiB=${blobs.count}`,
    partnerOk, partnerOk ? 'Zero oversized blobs and zero unlicensed prod transitive deps.' : 'Weight or license hygiene issue detected.');
  const m = { prodDeps: pkg.prodDeps, devDeps: pkg.devDeps, transitiveTotal: lock.transitiveTotal, transitiveProd: lock.transitiveProd,
    unlicensedProd: lock.unlicensedProd, shippedEntries: man.shippedEntries, shippedFiles: man.shippedFiles, oversizedBlobs: blobs.count };
  return mkDim('weight', 'Dependency & Bundle Weight', 'MEASURED', score, summary, p, findings, m);
}
