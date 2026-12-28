#!/usr/bin/env node
// run-screen-matrix: runnable CLI validator for embed-shell-matrix.ts receipts.
//   node packages/ui-verify/bin/run-screen-matrix.ts [--trace <receipt.json>] [--viewports mobile,tablet,desktop]
//        [--themes dark,light] [--required-route <route>] [--require-embedded] [--require-layout] [--json]
// With no arguments, validates the committed Chromium receipt at packages/ui-verify/fixtures/screen-matrix/knowledge-reader-receipt.json.
import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import {
  assertMatrixTrace,
  auditViewportLayout,
  REQUIRED_THEMES,
  type LayoutFailure,
  type MatrixCheckpoint,
  type MatrixTrace,
  type MatrixTraceResult,
  type OffscreenClipMeasurement,
  type TapTargetMeasurement,
  type ViewportLayoutAuditResult,
  type ViewportLayoutSample,
} from '../embed-shell-matrix.ts';

export interface ScreenMatrixIo { readonly out: (s: string) => void; readonly err: (s: string) => void }
export interface ParsedMatrixReceipt {
  readonly app?: string;
  readonly source?: string;
  readonly trace: MatrixTrace;
  readonly layout: readonly ViewportLayoutSample[];
}
export interface ScreenMatrixOptions {
  readonly tracePath?: string;
  readonly requiredViewports?: readonly string[];
  readonly requiredThemes?: readonly string[];
  readonly requiredRoutes?: readonly string[];
  readonly requireEmbeddedHost?: boolean;
  readonly requireLayout?: boolean;
}
export interface ScreenMatrixReport {
  readonly ok: boolean;
  readonly tracePath: string;
  readonly requiredViewports: readonly string[];
  readonly requiredThemes: readonly string[];
  readonly requiredRoutes?: readonly string[];
  readonly expectedCells: number;
  readonly matrix: MatrixTraceResult;
  readonly layout?: ViewportLayoutAuditResult;
}

export const DEFAULT_TRIAL_VIEWPORTS = ['mobile', 'tablet', 'desktop'] as const;
export const DEFAULT_RECEIPT_PATH = join(fileURLToPath(new URL('../fixtures/screen-matrix', import.meta.url)), 'knowledge-reader-receipt.json');
const REAL_IO: ScreenMatrixIo = { out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s) };
const USAGE = [
  'usage: run-screen-matrix.ts [--trace <receipt.json>] [--viewports mobile,tablet,desktop]',
  '       [--themes dark,light] [--required-route <route>] [--require-embedded] [--require-layout] [--json]',
].join('\n');

function parseCheckpoint(raw: unknown, index: number): MatrixCheckpoint {
  if (!isRecord(raw) || typeof raw['viewport'] !== 'string' || typeof raw['theme'] !== 'string') {
    throw new Error(`invalid checkpoint at checkpoints[${String(index)}]: expected { viewport, theme, pass, ... }`);
  }
  const surface = raw['surfaceMode'];
  const surfaceMode = surface === 'standalone' || surface === 'embedded-in-host' ? surface : undefined;
  return {
    viewport: raw['viewport'],
    theme: raw['theme'],
    pass: raw['pass'] === true,
    ...(typeof raw['id'] === 'string' ? { id: raw['id'] } : {}),
    ...(typeof raw['route'] === 'string' ? { route: raw['route'] } : {}),
    ...(typeof raw['measuredWidth'] === 'number' ? { measuredWidth: raw['measuredWidth'] } : {}),
    ...(typeof raw['measuredHeight'] === 'number' ? { measuredHeight: raw['measuredHeight'] } : {}),
    ...(typeof raw['url'] === 'string' ? { url: raw['url'] } : {}),
    ...(typeof raw['screenshotSha256'] === 'string' ? { screenshotSha256: raw['screenshotSha256'] } : {}),
    ...(surfaceMode === undefined ? {} : { surfaceMode }),
    ...(typeof raw['standaloneChromeVisible'] === 'boolean' ? { standaloneChromeVisible: raw['standaloneChromeVisible'] } : {}),
    ...(typeof raw['iframeVisible'] === 'boolean' ? { iframeVisible: raw['iframeVisible'] } : {}),
    ...(typeof raw['detail'] === 'string' ? { detail: raw['detail'] } : {}),
  };
}

function parseLayoutSamples(raw: unknown): ViewportLayoutSample[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('invalid receipt layout: expected array');
  return raw.map((item, i) => {
    if (!isRecord(item) || typeof item['viewport'] !== 'string' || typeof item['route'] !== 'string'
      || typeof item['clientWidth'] !== 'number' || typeof item['scrollWidth'] !== 'number') {
      throw new Error(`invalid layout sample at layout[${String(i)}]`);
    }
    const elements: OffscreenClipMeasurement[] = Array.isArray(item['elements'])
      ? item['elements']
        .filter((e): e is Record<string, unknown> => (
          isRecord(e) && typeof e['selector'] === 'string' && typeof e['left'] === 'number' && typeof e['right'] === 'number'
        ))
        .map((e) => ({ selector: String(e['selector']), left: Number(e['left']), right: Number(e['right']) }))
      : [];
    const tapTargets: TapTargetMeasurement[] = Array.isArray(item['tapTargets'])
      ? item['tapTargets']
        .filter((t): t is Record<string, unknown> => (
          isRecord(t) && typeof t['selector'] === 'string' && typeof t['width'] === 'number' && typeof t['height'] === 'number'
        ))
        .map((t) => ({ selector: String(t['selector']), width: Number(t['width']), height: Number(t['height']) }))
      : [];
    return { viewport: item['viewport'], route: item['route'], clientWidth: item['clientWidth'], scrollWidth: item['scrollWidth'], elements, tapTargets };
  });
}

/** Parse a matrix receipt JSON object into a typed trace plus optional layout samples. */
export function parseMatrixReceipt(raw: unknown): ParsedMatrixReceipt {
  if (!isRecord(raw) || !Array.isArray(raw['checkpoints'])) {
    throw new Error('invalid matrix receipt: expected object with checkpoints[] array');
  }
  const verdict = raw['summaryVerdict'];
  const summaryVerdict = verdict === 'PASS' || verdict === 'FAIL' ? verdict : undefined;
  return {
    ...(typeof raw['app'] === 'string' ? { app: raw['app'] } : {}),
    ...(typeof raw['source'] === 'string' ? { source: raw['source'] } : {}),
    trace: {
      checkpoints: raw['checkpoints'].map((cp, i) => parseCheckpoint(cp, i)),
      ...(typeof raw['claimedPass'] === 'boolean' ? { claimedPass: raw['claimedPass'] } : {}),
      ...(summaryVerdict === undefined ? {} : { summaryVerdict }),
    },
    layout: parseLayoutSamples(raw['layout']),
  };
}

/** Validate a matrix receipt JSON file across required viewports x themes (and optional required routes) and layout samples. */
export function runScreenMatrix(opts: ScreenMatrixOptions = {}): ScreenMatrixReport {
  const tracePath = resolve(opts.tracePath ?? DEFAULT_RECEIPT_PATH);
  const receipt = parseMatrixReceipt(parseJson(readFileSync(tracePath, 'utf8')));
  const requiredViewports = opts.requiredViewports ?? [...DEFAULT_TRIAL_VIEWPORTS];
  const requiredThemes = opts.requiredThemes ?? [...REQUIRED_THEMES];
  const requiredRoutes = opts.requiredRoutes !== undefined && opts.requiredRoutes.length > 0
    ? [...new Set(opts.requiredRoutes)]
    : undefined;
  const matrix = assertMatrixTrace(receipt.trace, {
    requiredViewports,
    requiredThemes,
    ...(requiredRoutes === undefined ? {} : { requiredRoutes }),
    requireEmbeddedHost: opts.requireEmbeddedHost === true,
  });
  const layout = opts.requireLayout === true || receipt.layout.length > 0 ? auditViewportLayout(receipt.layout) : undefined;
  const ok = matrix.ok && (layout === undefined || layout.ok);
  return {
    ok,
    tracePath,
    requiredViewports,
    requiredThemes,
    ...(requiredRoutes === undefined ? {} : { requiredRoutes }),
    expectedCells: requiredViewports.length * requiredThemes.length * (requiredRoutes?.length ?? 1),
    matrix,
    ...(layout === undefined ? {} : { layout }),
  };
}

function parseList(raw: string, flag: string): string[] {
  const items = raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  if (items.length === 0) throw new Error(`invalid ${flag}: expected comma-separated non-empty values`);
  return items;
}

function parseRepeatableList(values: readonly string[] | undefined, flag: string): string[] | undefined {
  if (values === undefined || values.length === 0) return undefined;
  const items: string[] = [];
  for (const raw of values) items.push(...parseList(raw, flag));
  return [...new Set(items)];
}

function formatText(report: ScreenMatrixReport): string {
  if (report.ok) {
    const routeNote = report.requiredRoutes === undefined ? '' : ` across ${String(report.requiredRoutes.length)} route(s)`;
    const layoutNote = report.layout === undefined ? '' : `, ${String(report.layout.checked)} layout sample(s) clean`;
    const count = `${String(report.matrix.passedCheckpoints)}/${String(report.matrix.totalCheckpoints)}`;
    return `screen-matrix: PASS (${count} checkpoints covering ${String(report.expectedCells)} cell(s)${routeNote}${layoutNote})\n`;
  }
  const lines = [
    ...report.matrix.failures.map((f) => `- [${f.code}] ${f.detail} (fix: ${f.fix})`),
    ...(report.layout?.failures.map((f: LayoutFailure) => `- [${f.code}] ${f.detail} (fix: ${f.fix})`) ?? []),
  ];
  return `screen-matrix: FAIL (${String(lines.length)} violation(s))\n${lines.join('\n')}\n`;
}

export function main(argv: readonly string[], io: ScreenMatrixIo = REAL_IO): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: false,
      strict: true,
      options: {
        trace: { type: 'string' },
        viewports: { type: 'string' },
        themes: { type: 'string' },
        'required-route': { type: 'string', multiple: true },
        'require-embedded': { type: 'boolean', default: false },
        'require-layout': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (e) { io.err(`run-screen-matrix: ${e instanceof Error ? e.message : String(e)}\n${USAGE}\n`); return 2; }
  const { values } = parsed;
  if (values.help) { io.out(`${USAGE}\n`); return 0; }
  try {
    const requiredRoutes = parseRepeatableList(values['required-route'], '--required-route');
    const report = runScreenMatrix({
      ...(values.trace === undefined ? {} : { tracePath: values.trace }),
      ...(values.viewports === undefined ? {} : { requiredViewports: parseList(values.viewports, '--viewports') }),
      ...(values.themes === undefined ? {} : { requiredThemes: parseList(values.themes, '--themes') }),
      ...(requiredRoutes === undefined ? {} : { requiredRoutes }),
      requireEmbeddedHost: values['require-embedded'],
      requireLayout: values['require-layout'],
    });
    io.out(values.json ? `${JSON.stringify(report, null, 2)}\n` : formatText(report));
    return report.ok ? 0 : 1;
  } catch (e) { io.err(`run-screen-matrix: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
