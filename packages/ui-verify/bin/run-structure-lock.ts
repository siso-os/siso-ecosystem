#!/usr/bin/env node
// run-structure-lock: runnable CLI harness for ui-structure-lock.ts.
//   node packages/ui-verify/bin/run-structure-lock.ts [verify] [--map <file>] [--manifest <file>] [--screens-dir <dir>] [--screen id=file]... [--json]
//   node packages/ui-verify/bin/run-structure-lock.ts lock --out <file> --spec <id>:<screen>:<title>:<html-file>... [--json]
// With no arguments, verifies the committed two-screen trial under packages/ui-verify/fixtures/structure-lock/.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { lockFeature, toJson, verifyLock, type Control, type Failure, type Feature, type FeatureMap } from '../ui-structure-lock.ts';

export interface StructureLockIo { readonly out: (s: string) => void; readonly err: (s: string) => void }
export interface StructureLockOptions {
  readonly mapPath?: string;
  readonly manifestPath?: string;
  readonly screensDir?: string;
  readonly screenOverrides?: Readonly<Record<string, string>>;
}
export interface StructureLockReport {
  readonly ok: boolean;
  readonly mapPath: string;
  readonly checkedFeatures: number;
  readonly lockedControls: number;
  readonly added: readonly Control[];
  readonly failures: readonly Failure[];
  readonly report: string;
}

const DEFAULT_FIXTURE_DIR = fileURLToPath(new URL('../fixtures/structure-lock', import.meta.url));
export const DEFAULT_MAP_PATH = join(DEFAULT_FIXTURE_DIR, 'feature-map.json');
export const DEFAULT_MANIFEST_PATH = join(DEFAULT_FIXTURE_DIR, 'manifest.json');
const REAL_IO: StructureLockIo = { out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s) };
const USAGE = [
  'usage: run-structure-lock.ts [verify] [--map <file>] [--manifest <file>] [--screens-dir <dir>] [--screen id=file]... [--json]',
  '     | run-structure-lock.ts lock --out <file> --spec <id>:<screen>:<title>:<html-file>... [--json]',
].join('\n');

function parseControl(raw: unknown, where: string): Control {
  if (!isRecord(raw) || typeof raw['scope'] !== 'string' || typeof raw['role'] !== 'string' || typeof raw['name'] !== 'string') {
    throw new Error(`invalid control in ${where}: expected { scope, role, name, field? }`);
  }
  if (raw['field'] !== undefined && typeof raw['field'] !== 'string') {
    throw new Error(`invalid control.field in ${where}: expected string`);
  }
  return { scope: raw['scope'], role: raw['role'], name: raw['name'], ...(raw['field'] === undefined ? {} : { field: raw['field'] }) };
}

function parseFeature(raw: unknown, index: number): Feature {
  const where = `features[${String(index)}]`;
  if (
    !isRecord(raw) || typeof raw['id'] !== 'string' || typeof raw['title'] !== 'string'
    || typeof raw['screen'] !== 'string' || !Array.isArray(raw['controls'])
  ) {
    throw new Error(`invalid ${where}: expected { id, title, screen, controls[] }`);
  }
  return {
    id: raw['id'],
    title: raw['title'],
    screen: raw['screen'],
    controls: raw['controls'].map((c, i) => parseControl(c, `${where}.controls[${String(i)}]`)),
  };
}

/** Parse and validate a `siso` FeatureMap JSON file (version 1). */
export function loadFeatureMap(mapPath: string): FeatureMap {
  const parsed = parseJson(readFileSync(resolve(mapPath), 'utf8'));
  if (!isRecord(parsed) || parsed['version'] !== 1 || !Array.isArray(parsed['features'])) {
    throw new Error(`invalid feature map "${mapPath}": expected { version: 1, features: [...] }`);
  }
  return { version: 1, features: parsed['features'].map((f, i) => parseFeature(f, i)) };
}

function loadManifest(manifestPath: string): Record<string, string> {
  const abs = resolve(manifestPath);
  const parsed = parseJson(readFileSync(abs, 'utf8'));
  if (!isRecord(parsed) || parsed['version'] !== 1 || !isRecord(parsed['screens'])) {
    throw new Error(`invalid manifest "${manifestPath}": expected { version: 1, screens: { [id]: path } }`);
  }
  const base = dirname(abs);
  const out: Record<string, string> = {};
  for (const [id, rel] of Object.entries(parsed['screens'])) {
    if (typeof rel !== 'string' || rel.length === 0) throw new Error(`invalid manifest screen entry for "${id}"`);
    out[id] = resolve(base, rel);
  }
  return out;
}

/** Run `verifyLock` against a feature map and HTML screen files (defaults to the committed two-screen trial). */
export function runStructureLock(opts: StructureLockOptions = {}): StructureLockReport {
  const mapPath = resolve(opts.mapPath ?? DEFAULT_MAP_PATH);
  const map = loadFeatureMap(mapPath);
  const manifestPath = opts.manifestPath ?? (opts.mapPath === undefined && opts.screensDir === undefined ? DEFAULT_MANIFEST_PATH : undefined);
  const manifest = manifestPath === undefined ? {} : loadManifest(manifestPath);
  const screens: Record<string, string | undefined> = {};
  for (const feature of map.features) {
    const override = opts.screenOverrides?.[feature.screen];
    if (override !== undefined) { screens[feature.screen] = readFileSync(resolve(override), 'utf8'); continue; }
    const mapped = manifest[feature.screen];
    if (mapped !== undefined) { screens[feature.screen] = existsSync(mapped) ? readFileSync(mapped, 'utf8') : undefined; continue; }
    if (opts.screensDir !== undefined) {
      const candidate = join(resolve(opts.screensDir), `${feature.screen}.html`);
      screens[feature.screen] = existsSync(candidate) ? readFileSync(candidate, 'utf8') : undefined;
    }
  }
  const result = verifyLock(map, screens);
  const lockedControls = map.features.reduce((sum, f) => sum + f.controls.length, 0);
  return {
    ok: result.ok,
    mapPath,
    checkedFeatures: map.features.length,
    lockedControls,
    added: result.added,
    failures: result.failures,
    report: result.report,
  };
}

function parseScreenOverrides(entries: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of entries) {
    const eq = entry.indexOf('=');
    if (eq <= 0 || eq === entry.length - 1) throw new Error(`invalid --screen "${entry}": expected <id>=<html-file>`);
    out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return out;
}

function runLockCommand(outPath: string, specs: readonly string[], json: boolean, io: StructureLockIo): number {
  if (specs.length === 0) throw new Error('lock needs at least one --spec <id>:<screen>:<title>:<html-file>');
  const features: Feature[] = specs.map((spec) => {
    const parts = spec.split(':');
    const [id, screen, title, ...rest] = parts;
    const htmlPath = rest.join(':');
    if (!id || !screen || !title || !htmlPath) throw new Error(`invalid --spec "${spec}": expected <id>:<screen>:<title>:<html-file>`);
    return lockFeature(id, title, screen, readFileSync(resolve(htmlPath), 'utf8'));
  });
  const map: FeatureMap = { version: 1, features };
  const target = resolve(outPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, toJson(map));
  const totalControls = features.reduce((sum, f) => sum + f.controls.length, 0);
  const text = `structure-lock: wrote ${String(features.length)} feature(s) (${String(totalControls)} controls) -> ${target}\n`;
  io.out(json ? `${JSON.stringify({ ok: true, out: target, features: features.length, totalControls }, null, 2)}\n` : text);
  return 0;
}

export function main(argv: readonly string[], io: StructureLockIo = REAL_IO): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        map: { type: 'string' },
        manifest: { type: 'string' },
        'screens-dir': { type: 'string' },
        screen: { type: 'string', multiple: true, default: [] },
        out: { type: 'string' },
        spec: { type: 'string', multiple: true, default: [] },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (e) { io.err(`run-structure-lock: ${e instanceof Error ? e.message : String(e)}\n${USAGE}\n`); return 2; }
  const { values, positionals } = parsed;
  if (values.help) { io.out(`${USAGE}\n`); return 0; }
  const cmd = positionals[0] ?? 'verify';
  try {
    if (cmd === 'lock') {
      if (values.out === undefined) { io.err(`run-structure-lock: lock needs --out <file>\n${USAGE}\n`); return 2; }
      return runLockCommand(values.out, values.spec, values.json, io);
    }
    if (cmd !== 'verify' || positionals.length > 1) { io.err(`run-structure-lock: unknown command "${cmd}"\n${USAGE}\n`); return 2; }
    const report = runStructureLock({
      ...(values.map === undefined ? {} : { mapPath: values.map }),
      ...(values.manifest === undefined ? {} : { manifestPath: values.manifest }),
      ...(values['screens-dir'] === undefined ? {} : { screensDir: values['screens-dir'] }),
      screenOverrides: parseScreenOverrides(values.screen),
    });
    if (values.json) io.out(`${JSON.stringify(report, null, 2)}\n`);
    else if (report.ok) {
      const summary = `${String(report.checkedFeatures)} feature(s), ${String(report.lockedControls)} locked control(s), ${String(report.added.length)} added`;
      io.out(`structure-lock: PASS (${summary})\n`);
    }
    else io.out(`structure-lock: FAIL (${String(report.failures.length)} violation(s))\n${report.report}\n`);
    return report.ok ? 0 : 1;
  } catch (e) { io.err(`run-structure-lock: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
