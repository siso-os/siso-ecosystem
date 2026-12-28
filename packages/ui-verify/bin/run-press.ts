#!/usr/bin/env node
// run-press: CLI for packages/ui-verify/press — presses every pressable control on every page of a loopback web app.
//   node packages/ui-verify/bin/run-press.ts --url http://127.0.0.1:3000 --pages /,/settings --json .out/press.json
//   node packages/ui-verify/bin/run-press.ts --url http://127.0.0.1:3001 --baseline http://127.0.0.1:3000 --json .out/compare.json
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import {
  analyzeUiImpact,
  comparePress,
  DEFAULT_LIMITS,
  EVERY_LIMITS,
  formatPressReport,
  normalizePages,
  pressAll,
  TIME_LIMITS,
  readAccepted,
  type ComparePressReport,
  type ImpactRule,
  type Limits,
  type PageTarget,
  type PressReport,
  type PressViewport,
  type Slice,
  type UiImpactReport,
} from '../press/index.ts';

export interface RunPressIo {
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
}

const REAL_IO: RunPressIo = {
  out: (s) => { process.stdout.write(s); },
  err: (s) => { process.stderr.write(s); },
};

const USAGE = [
  'usage: run-press.ts --url <loopback-url> [options]',
  '  --url <url>             Loopback app URL to press (required)',
  '  --baseline <url>        Optional baseline loopback URL for two-build comparison',
  '  --pages <csv>           Comma-separated paths (e.g. /,/settings) or name=/path entries',
  '  --viewports <csv>       Comma-separated WxH or name:WxH viewports (default 1280x800)',
  '  --depth <n>             Max press depth (default 3)',
  '  --per-page <n>          Max presses per page (default 40)',
  '  --per-group <n>         Max controls per repeating group (default 6)',
  '  --opened <n>            Max newly opened controls per press (default 14)',
  '  --twins <n>             Max identical-name siblings to press (default 2)',
  '  --every                 Use high limits (depth 3, perPage 1500, perGroup 400)',
  '  --slice <at>/<of>       Shard slice, e.g. 0/4',
  '  --once                  Press each different control once in the run, not on every page that shows it',
  '  --control-ms <n>        Time limit for one control (default 90000)',
  '  --page-ms <n>           Time limit for one page at one width (default 900000)',
  '  --run-ms <n>            Time limit for the whole run (default 3600000)',
  '  --quiet                 No progress line per page and control on stderr',
  '  --block-words <csv>     Extra words or phrases never to press',
  '  --block-roles <csv>     Extra ARIA roles never to press',
  '  --accepted <file>       Accepted-differences JSON (compare mode): step, differs, why, since, until (<= 90 days ahead)',
  '  --impact-base <ref>     Git base ref for UI-impact page selection',
  '  --impact-config <file>  JSON file with { uiInputPaths, rules } for --impact-base',
  '  --repo <dir>            Repository root for --impact-base (default cwd)',
  '  --json <file>           Write JSON report to <file> (use - for stdout)',
  '  -h, --help              Show this help',
].join('\n');

function parsePositiveInt(raw: string, flag: string, allowZero = false): number {
  if (!/^\d+$/.test(raw.trim())) throw new Error(`invalid ${flag} "${raw}": expected non-negative integer`);
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || (!allowZero && n < 1)) {
    throw new Error(`invalid ${flag} "${raw}": expected ${allowZero ? '>= 0' : '>= 1'}`);
  }
  return n;
}

function parseCsv(raw: string): string[] {
  return raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
}

export function parsePagesArg(raw: string): PageTarget[] {
  const parts = parseCsv(raw);
  if (parts.length === 0) throw new Error('invalid --pages: expected at least one path');
  return parts.map((entry) => {
    const eq = entry.indexOf('=');
    if (eq > 0 && entry.slice(eq + 1).startsWith('/')) {
      return { name: entry.slice(0, eq).trim(), path: entry.slice(eq + 1).trim() };
    }
    const path = entry.startsWith('/') ? entry : `/${entry}`;
    return { name: path === '/' ? 'home' : path.replace(/^\/+/, ''), path };
  });
}

export function parseViewportsArg(raw: string): PressViewport[] {
  const parts = parseCsv(raw);
  if (parts.length === 0) throw new Error('invalid --viewports: expected at least one WxH entry');
  return parts.map((part) => {
    const m = /^(?:([a-z0-9_-]+):)?(\d{3,4})x(\d{3,4})$/i.exec(part);
    if (m === null) throw new Error(`invalid viewport "${part}" (expected WxH or name:WxH)`);
    const width = Number.parseInt(m[2] ?? '', 10);
    const height = Number.parseInt(m[3] ?? '', 10);
    if (width < 240 || width > 4096 || height < 240 || height > 4096) {
      throw new Error(`viewport "${part}" out of range 240..4096`);
    }
    const name = m[1];
    return {
      ...(name === undefined ? {} : { name }),
      width,
      height,
      mobile: width <= 500,
    };
  });
}

export function parseSliceArg(raw: string): Slice {
  const m = /^(\d+)\/(\d+)$/.exec(raw.trim());
  if (m === null) throw new Error(`invalid --slice "${raw}" (expected at/of like 0/4)`);
  const at = Number.parseInt(m[1] ?? '', 10);
  const of = Number.parseInt(m[2] ?? '', 10);
  if (of < 1 || at < 0 || at >= of) {
    throw new Error(`invalid --slice "${raw}" (require 0 <= at < of)`);
  }
  return { at, of };
}

interface ImpactConfig {
  readonly uiInputPaths: readonly string[];
  readonly rules: readonly ImpactRule[];
}

function readImpactConfig(filePath: string): ImpactConfig {
  const parsed = parseJson(readFileSync(resolve(filePath), 'utf8'));
  if (!isRecord(parsed)) throw new Error(`invalid --impact-config "${filePath}": expected JSON object`);
  const uiInputPaths = Array.isArray(parsed['uiInputPaths'])
    ? parsed['uiInputPaths'].filter((x): x is string => typeof x === 'string')
    : [];
  const rules: ImpactRule[] = [];
  if (Array.isArray(parsed['rules'])) {
    for (const item of parsed['rules']) {
      if (!isRecord(item) || typeof item['match'] !== 'string') continue;
      const pages = item['pages'];
      if (pages === '*') {
        rules.push({ match: item['match'], pages: '*' });
      } else if (Array.isArray(pages)) {
        rules.push({ match: item['match'], pages: pages.filter((p): p is string => typeof p === 'string') });
      }
    }
  }
  return { uiInputPaths, rules };
}

function formatCompareReport(report: ComparePressReport): string {
  const head = `${report.ok ? 'PASS' : 'FAIL'} press-compare (${report.baselineUrl} vs ${report.candidateUrl}): `
    + `${String(report.sameCount)}/${String(report.stepsCompared)} same, `
    + `${String(report.differentCount)} different, ${String(report.onPurposeCount)} accepted, `
    + `${String(report.unusedAcceptedCount)} unused accepted (${String(report.durationMs)} ms)`;
  const diffLines = report.diffs.map((d) => `  DIFF (${d.viewport}) ${d.step}: ${d.differs.join('; ')}`);
  return `${[head, ...diffLines].join('\n')}\n`;
}

function writeJsonOutput(dest: string, payload: unknown, io: RunPressIo): void {
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  if (dest === '-') {
    io.out(text);
    return;
  }
  const abs = resolve(dest);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, 'utf8');
}

export async function main(argv: readonly string[], io: RunPressIo = REAL_IO): Promise<number> {
  let values: {
    readonly url?: string | undefined;
    readonly baseline?: string | undefined;
    readonly pages?: string | undefined;
    readonly viewports?: string | undefined;
    readonly depth?: string | undefined;
    readonly 'per-page'?: string | undefined;
    readonly 'per-group'?: string | undefined;
    readonly opened?: string | undefined;
    readonly twins?: string | undefined;
    readonly once?: boolean | undefined;
    readonly every?: boolean | undefined;
    readonly slice?: string | undefined;
    readonly 'control-ms'?: string | undefined;
    readonly 'page-ms'?: string | undefined;
    readonly 'run-ms'?: string | undefined;
    readonly quiet?: boolean | undefined;
    readonly 'block-words'?: string | undefined;
    readonly 'block-roles'?: string | undefined;
    readonly accepted?: string | undefined;
    readonly 'impact-base'?: string | undefined;
    readonly 'impact-config'?: string | undefined;
    readonly repo?: string | undefined;
    readonly json?: string | undefined;
    readonly help?: boolean | undefined;
  };
  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: false,
      strict: true,
      options: {
        url: { type: 'string' },
        baseline: { type: 'string' },
        pages: { type: 'string' },
        viewports: { type: 'string' },
        depth: { type: 'string' },
        'per-page': { type: 'string' },
        'per-group': { type: 'string' },
        opened: { type: 'string' },
        twins: { type: 'string' },
        every: { type: 'boolean', default: false },
        once: { type: 'boolean', default: false },
        slice: { type: 'string' },
        'control-ms': { type: 'string' },
        'page-ms': { type: 'string' },
        'run-ms': { type: 'string' },
        quiet: { type: 'boolean', default: false },
        'block-words': { type: 'string' },
        'block-roles': { type: 'string' },
        accepted: { type: 'string' },
        'impact-base': { type: 'string' },
        'impact-config': { type: 'string' },
        repo: { type: 'string' },
        json: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    values = parsed.values;
  } catch (e) {
    io.err(`run-press: ${e instanceof Error ? e.message : String(e)}\n${USAGE}\n`);
    return 2;
  }

  if (values.help === true) {
    io.out(`${USAGE}\n`);
    return 0;
  }
  if (values.url === undefined || values.url.trim() === '') {
    io.err(`run-press: --url is required\n${USAGE}\n`);
    return 2;
  }

  try {
    const baseLimits = values.every === true ? EVERY_LIMITS : DEFAULT_LIMITS;
    const limits: Limits = {
      depth: values.depth === undefined ? baseLimits.depth : parsePositiveInt(values.depth, '--depth'),
      perPage: values['per-page'] === undefined ? baseLimits.perPage : parsePositiveInt(values['per-page'], '--per-page', true),
      perGroup: values['per-group'] === undefined ? baseLimits.perGroup : parsePositiveInt(values['per-group'], '--per-group'),
      opened: values.opened === undefined ? baseLimits.opened : parsePositiveInt(values.opened, '--opened'),
      twins: values.twins === undefined ? baseLimits.twins : parsePositiveInt(values.twins, '--twins'),
    };
    const requestedPages = values.pages === undefined ? undefined : parsePagesArg(values.pages);
    const viewports = values.viewports === undefined ? undefined : parseViewportsArg(values.viewports);
    const slice = values.slice === undefined ? undefined : parseSliceArg(values.slice);
    const blockWords = values['block-words'] === undefined ? undefined : parseCsv(values['block-words']);
    const blockRoles = values['block-roles'] === undefined ? undefined : parseCsv(values['block-roles']);
    const blockPolicy = blockWords !== undefined || blockRoles !== undefined
      ? { ...(blockWords === undefined ? {} : { blockedWords: blockWords }), ...(blockRoles === undefined ? {} : { blockedRoles: blockRoles }) }
      : undefined;

    let pagesToRun: PageTarget[] | undefined = requestedPages;
    let impact: UiImpactReport | undefined;
    if (values['impact-base'] !== undefined) {
      const normalized = normalizePages(new URL(values.url), requestedPages);
      const cfg = values['impact-config'] === undefined
        ? { uiInputPaths: [] as readonly string[], rules: [] as readonly ImpactRule[] }
        : readImpactConfig(values['impact-config']);
      impact = analyzeUiImpact({
        repoRoot: values.repo ?? process.cwd(),
        baseRef: values['impact-base'],
        allPages: normalized.map((p) => p.path),
        uiInputPaths: cfg.uiInputPaths,
        rules: cfg.rules,
      });
      const affectedSet = new Set(impact.affectedPages);
      pagesToRun = normalized.filter((p) => affectedSet.has(p.path));
      if (pagesToRun.length === 0) {
        const unmeasuredReport: PressReport & { readonly verdict: 'NOT_MEASURED'; readonly impact: UiImpactReport } = {
          ok: false,
          verdict: 'NOT_MEASURED',
          url: values.url,
          limits,
          ...(slice === undefined ? {} : { slice }),
          measuredPages: 0,
          notMeasuredPages: impact.skippedPages.length,
          totalFound: 0,
          totalPressed: 0,
          totalOmitted: 0,
          totalFaults: 0,
          durationMs: 0,
          pages: impact.skippedPages.map((s) => ({
            page: { name: s.page === '/' ? 'home' : s.page.replace(/^\/+/, ''), path: s.page },
            viewport: 'none',
            status: 'not-measured',
            notMeasuredReason: s.reason,
            foundCount: 0,
            domInteractiveCount: 0,
            pressedCount: 0,
            stepsRun: 0,
            omittedCount: 0,
            omitted: [],
            faults: [],
            durationMs: 0,
          })),
          faults: [],
          impact,
        };
        if (values.json !== undefined) writeJsonOutput(values.json, unmeasuredReport, io);
        if (values.json !== '-') {
          io.out(`NOT MEASURED press (${values.url}): 0 UI inputs changed; ${String(impact.skippedPages.length)} page(s) not measured\n`);
        }
        return 0;
      }
    }

    if (values.baseline !== undefined) {
      const accepted = values.accepted === undefined ? undefined : readAccepted(resolve(values.accepted));
      const report = await comparePress({
        baselineUrl: values.baseline,
        candidateUrl: values.url,
        pages: pagesToRun,
        viewports,
        limits,
        slice,
        blockPolicy,
        accepted,
      });
      const payload = impact === undefined ? report : { ...report, impact };
      if (values.json !== undefined) writeJsonOutput(values.json, payload, io);
      if (values.json !== '-') io.out(formatCompareReport(report));
      return report.ok ? 0 : 1;
    }

    const limitMs = (flag: 'control-ms' | 'page-ms' | 'run-ms'): number => (values[flag] === undefined
      ? TIME_LIMITS[flag === 'control-ms' ? 'controlMs' : flag === 'page-ms' ? 'pageMs' : 'runMs'] : parsePositiveInt(values[flag], `--${flag}`));
    const report = await pressAll({
        once: values.once === true,
      time: { controlMs: limitMs('control-ms'), pageMs: limitMs('page-ms'), runMs: limitMs('run-ms') },
      onProgress: values.quiet === true ? undefined : (line) => { io.err(`press: ${line}\n`); },
      url: values.url,
      pages: pagesToRun,
      viewports,
      limits,
      slice,
      blockPolicy,
      notMeasuredPages: impact?.skippedPages,
    });
    const payload = impact === undefined ? report : { ...report, impact };
    if (values.json !== undefined) writeJsonOutput(values.json, payload, io);
    if (values.json !== '-') io.out(formatPressReport(report));
    return report.ok ? 0 : 1;
  } catch (e) {
    io.err(`run-press: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
