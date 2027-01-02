#!/usr/bin/env node
// siso-screen-map: CLI door for packages/screen-check/screen-map.
//   siso screen-map gaps --map <map.json> --dir <app-dir>   compare code surfaces against the map both ways
//   siso screen-map walk --map <map.json> --url <origin> [--only a,b] [--known <known.json>] [--json]
//                                                          open every mapped screen read-only in Chrome and report faults
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readJsonFile } from '../../../contract/contract.api.ts';
import { isRecord } from '../../../contract/contract.api.ts';
import { openChrome } from '../../../ui-verify/index.ts';
import type { Browser } from '../../../ui-verify/index.ts';
import { mapGaps, parseScreenMap, surfacesIn, walkScreens } from '../index.ts';
import type { Known, LookKind } from '../index.ts';

const USAGE = [
  'usage: siso screen-map gaps --map <map.json> --dir <app-dir> [--json]',
  '     | siso screen-map walk --map <map.json> --url <origin> [--only a,b] [--known <known.json>] [--json]',
].join('\n');

const SOURCE_FILE = /\.(?:html|htm|tsx|jsx|ts|js|mjs|cjs|svelte|vue)$/;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.out', 'dist', 'build', 'coverage']);
const LOOK_KINDS: ReadonlySet<string> = new Set<LookKind>(['blank', 'words-on-words', 'cut-off', 'off-centre', 'mostly-empty']);

function collectFiles(root: string, dir = root, out = new Map<string, string>()): Map<string, string> {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(item.name)) continue;
    const abs = join(dir, item.name);
    if (item.isDirectory()) collectFiles(root, abs, out);
    else if (item.isFile() && SOURCE_FILE.test(item.name)) {
      out.set(relative(root, abs).replaceAll('\\', '/'), readFileSync(abs, 'utf8'));
    }
  }
  return out;
}

function parseKnownList(raw: unknown): Known[] | null {
  if (!Array.isArray(raw)) return null;
  const out: Known[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item['screen'] !== 'string' || typeof item['why'] !== 'string') return null;
    const kind = item['kind'];
    if (typeof kind !== 'string' || !LOOK_KINDS.has(kind)) return null;
    out.push({ screen: item['screen'], kind: kind as LookKind, why: item['why'] });
  }
  return out;
}

export async function runScreenMapCli(
  argv: readonly string[],
  deps: {
    readonly out?: (s: string) => void;
    readonly err?: (s: string) => void;
    readonly openBrowser?: () => Promise<Browser>;
  } = {},
): Promise<number> {
  const out = deps.out ?? ((s) => void process.stdout.write(s));
  const err = deps.err ?? ((s) => void process.stderr.write(s));
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        map: { type: 'string' },
        dir: { type: 'string' },
        url: { type: 'string' },
        only: { type: 'string' },
        known: { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (e) {
    err(`siso screen-map: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) { out(`${USAGE}\n`); return 0; }
  const cmd = positionals[0];
  if (cmd !== 'gaps' && cmd !== 'walk') { err(`${USAGE}\n`); return 2; }
  if (values.map === undefined) { err(`${USAGE}\n`); return 2; }

  const mapParsed = parseScreenMap(readJsonFile(values.map));
  if (!mapParsed.ok) { err(`siso screen-map: ${mapParsed.error}\n`); return 2; }

  if (cmd === 'gaps') {
    if (values.dir === undefined) { err(`${USAGE}\n`); return 2; }
    const gaps = mapGaps(mapParsed.value, surfacesIn(collectFiles(values.dir)));
    if (values.json) out(`${JSON.stringify({ ok: gaps.length === 0, gaps }, null, 2)}\n`);
    else if (gaps.length === 0) out('PASS screen-map gaps: 0 gap(s)\n');
    else for (const g of gaps) out(`GAP ${g.kind} ${g.key}: ${g.line}\n`);
    return gaps.length === 0 ? 0 : 1;
  }

  if (values.url === undefined) { err(`${USAGE}\n`); return 2; }
  const only = values.only === undefined ? undefined : values.only.split(',').map((s) => s.trim()).filter(Boolean);
  let known: Known[] | undefined;
  if (values.known !== undefined) {
    const parsedKnown = parseKnownList(readJsonFile(values.known));
    if (parsedKnown === null) { err('siso screen-map: invalid --known file\n'); return 2; }
    known = parsedKnown;
  }
  let browser: Browser | undefined;
  try {
    browser = await (deps.openBrowser ?? openChrome)();
    const report = await walkScreens({
      map: mapParsed.value,
      origin: values.url,
      browser,
      ...(only !== undefined ? { only } : {}),
      ...(known !== undefined ? { known } : {}),
    });
    if (values.json) out(`${JSON.stringify(report, null, 2)}\n`);
    else {
      for (const s of report.screens) {
        out(`${s.faults.length === 0 ? 'clean' : 'BAD  '} ${s.id}${s.unsteady ? ' (unsteady)' : ''} `
          + `${s.faults.map((f) => `${f.kind}: ${f.line}`).join('; ')}\n`);
      }
      out(`${report.ok ? 'PASS' : 'FAIL'}: ${report.screens.length} screen(s)\n`);
    }
    return report.ok ? 0 : 1;
  } catch (e) {
    err(`${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  } finally {
    if (browser !== undefined) await browser.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await runScreenMapCli(process.argv.slice(2));
}
