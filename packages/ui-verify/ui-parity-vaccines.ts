// ui-parity-vaccines: single-source-of-truth cross-fleet ScarVaccines (VAX-UI-01..06) delegating directly to
// css-layer-order-guard and embed-shell-matrix, plus a repo state scanner so `siso vaccines` and `siso-ui audit`
// execute real checks against any checkout.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { runVaccineSuite, type ScarVaccine, type VaccineSuiteReport } from '../scar-promote/vaccines/index.ts';
import { auditHtmlLayerOrder, auditResetCascadeRegression, extractStylesheetHrefs, matchCssFile } from './css-layer-order-guard.ts';
import type { ComputedControlSample, ControlStyleRole, CssFileInput, LayerOrderViolation, ResetRegressionViolation } from './css-layer-order-guard.ts';
import { assertMatrixTrace, auditViewportLayout, scanApexLiveHostBypass, scanHostGatedFlags } from './embed-shell-matrix.ts';
import type {
  LayoutFailure, MatrixCheckpoint, MatrixFailure, MatrixTrace, OffscreenClipMeasurement,
  StaticScanFinding, StaticSourceFile, TapTargetMeasurement, ViewportLayoutSample,
} from './embed-shell-matrix.ts';

export interface UiParityHtmlFile { readonly name: string; readonly content: string }
export interface UiParityVaccineState {
  readonly html: string;
  readonly htmlFiles?: readonly UiParityHtmlFile[];
  readonly cssFiles: readonly CssFileInput[];
  readonly sourceFiles: readonly StaticSourceFile[];
  readonly trace: MatrixTrace;
  readonly requireEmbeddedHost?: boolean;
  readonly canonicalLiveHostHelper?: string;
}

const VALID_SHA = 'a'.repeat(64);
const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.out', 'dist', 'build', 'coverage', '.siso',
  'fixtures', '__fixtures__', 'testdata', 'replays', 'recordings', 'scratch',
]);
const NON_APP_PATH_RE = /(?:^|\/)(?:replays|recordings|fixtures|__fixtures__|testdata)\//i;
const TEST_FILE_RE = /(?:^|\/)(?:test|tests|__tests__|fixtures|test-support)\/|\.(?:test|spec|fixture)\.[cm]?[jt]sx?$/i;
const WORKSPACE_CONTAINERS = new Set([
  'apps', 'packages', 'services', 'clients', 'sites', 'ops',
  'pillars', 'blocks', 'workers', 'examples', 'demos', 'tools', 'plugins', 'extensions',
]);
const APP_SHELL_SUBDIRS = new Set(['public', 'static', 'www', 'src', 'html', 'pages', 'views', 'templates']);
const normRelPath = (raw: string): string => raw.replaceAll('\\', '/').replace(/^\.?\/+/, '');
const dirSegmentsOf = (relPath: string): string[] => normRelPath(relPath).split('/').slice(0, -1).filter(Boolean);

function mkCleanCheckpoint(viewport: 'desktop' | 'mobile', theme: 'dark' | 'light', pass = true): MatrixCheckpoint {
  return {
    id: `${viewport}-${theme}`, viewport, theme, pass,
    measuredWidth: viewport === 'desktop' ? 1440 : 390, measuredHeight: viewport === 'desktop' ? 900 : 844,
    url: `https://embed.example.test/app${theme === 'light' ? '?theme=light' : ''}`, screenshotSha256: VALID_SHA,
    surfaceMode: 'embedded-in-host', standaloneChromeVisible: false, iframeVisible: true,
  };
}

/** Build a clean reference `UiParityVaccineState` passing all 6 UI parity vaccines (including provenance). */
export function createCleanUiParityState(): UiParityVaccineState {
  return {
    html: '<!doctype html><html><head><style>@layer reset, base, kit, app, utilities, overrides;</style></head>\n'
      + '<body><link rel="stylesheet" href="/assets/app.css"><div id="root"></div></body></html>',
    cssFiles: [{
      name: 'src/styles/app.css',
      content: '@layer reset, base, kit, app;\n@layer kit { .btn-primary { border-radius: 8px; padding: 0 16px; } }\n',
    }],
    sourceFiles: [
      {
        path: 'src/flags/shell.ts',
        content: "const LIVE_HOSTS = new Set(['prod.example.com']);\nexport function isNewShellEnabled(): boolean {\n"
          + "  const host = window.location.hostname;\n  if (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.test')) return true;\n"
          + '  return LIVE_HOSTS.has(host);\n}',
      },
      {
        path: 'src/env/live-hosts.ts',
        content: 'export function isLiveHost(host: string, live: readonly string[]): boolean {\n'
          + "  const exact = new Set(live.filter((h) => h.split('.').length === 2));\n"
          + "  return live.some((h) => (exact.has(h) ? host === h : host === h || host.endsWith('.' + h)));\n}",
      },
      {
        path: 'src/env/check.ts',
        content: "import { isLiveHost } from './live-hosts.ts';\n"
          + 'export const blocksOrigin = (host: string, live: readonly string[]): boolean => isLiveHost(host, live);',
      },
    ],
    requireEmbeddedHost: true,
    canonicalLiveHostHelper: 'isLiveHost',
    trace: {
      summaryVerdict: 'PASS', claimedPass: true,
      checkpoints: [
        mkCleanCheckpoint('desktop', 'dark'), mkCleanCheckpoint('desktop', 'light'),
        mkCleanCheckpoint('mobile', 'dark'), mkCleanCheckpoint('mobile', 'light'),
      ],
    },
  };
}

const CLEAN = createCleanUiParityState();

function containerRootOf(relPath: string): string | null {
  const segs = dirSegmentsOf(relPath);
  for (let i = 0; i <= segs.length - 2; i++) {
    if (WORKSPACE_CONTAINERS.has((segs[i] ?? '').toLowerCase())) return segs.slice(0, i + 2).join('/');
  }
  return null;
}

function appRootOfHtml(htmlPath: string): string {
  const containerRoot = containerRootOf(htmlPath);
  if (containerRoot !== null) return containerRoot;
  const segs = dirSegmentsOf(htmlPath);
  while (segs.length > 0 && APP_SHELL_SUBDIRS.has((segs.at(-1) ?? '').toLowerCase())) segs.pop();
  return segs.join('/');
}

function scopeCssFilesForHtml(entry: UiParityHtmlFile, allCssFiles: readonly CssFileInput[]): readonly CssFileInput[] {
  if (allCssFiles.length === 0) return [];
  const appRoot = appRootOfHtml(entry.name);
  const subtreeCss = appRoot === ''
    ? allCssFiles.filter((f) => containerRootOf(f.name) === null)
    : allCssFiles.filter((f) => normRelPath(f.name).startsWith(`${appRoot}/`));
  const scoped: CssFileInput[] = [...subtreeCss];
  const seen = new Set(scoped);
  for (const href of extractStylesheetHrefs(entry.content)) {
    const local = matchCssFile(href, subtreeCss, entry.name, 'scoped');
    if (local) { if (!seen.has(local)) { seen.add(local); scoped.push(local); } continue; }
    const trimmed = href.trim();
    const cleanTarget = trimmed.split(/[?#]/)[0]?.replace(/^\.?\/+/, '') ?? '';
    if (trimmed.startsWith('/') && !cleanTarget.includes('/')) continue;
    const crossApp = matchCssFile(href, allCssFiles, entry.name, 'strict');
    if (crossApp && !seen.has(crossApp)) { seen.add(crossApp); scoped.push(crossApp); }
  }
  return scoped;
}

function htmlEntriesOf(state: UiParityVaccineState): readonly UiParityHtmlFile[] {
  if (state.htmlFiles && state.htmlFiles.length > 0) return state.htmlFiles.filter((e) => !NON_APP_PATH_RE.test(normRelPath(e.name)));
  return state.html === '' ? [] : [{ name: 'index.html', content: state.html }];
}

function checkVaxUi01(state: UiParityVaccineState): { readonly ok: boolean; readonly detail?: string } {
  for (const entry of htmlEntriesOf(state)) {
    const res = auditHtmlLayerOrder(entry.content, scopeCssFilesForHtml(entry, state.cssFiles), { htmlPath: entry.name });
    const hit = res.violations.find((v) => v.code !== 'UNEXPANDED_RELATIVE_IMPORT_IN_OR_AFTER_LAYER');
    if (hit) return { ok: false, detail: `${entry.name}: ${hit.detail}` };
  }
  return { ok: true };
}

function checkVaxUi02(state: UiParityVaccineState): { readonly ok: boolean; readonly detail?: string } {
  const hit = auditHtmlLayerOrder('', state.cssFiles).violations.find((v) => v.code === 'UNEXPANDED_RELATIVE_IMPORT_IN_OR_AFTER_LAYER');
  return hit ? { ok: false, detail: `${hit.where}: ${hit.detail}` } : { ok: true };
}

function checkVaxUi03(state: UiParityVaccineState): { readonly ok: boolean; readonly detail?: string } {
  const hit = scanHostGatedFlags(state.sourceFiles).findings[0];
  return hit ? { ok: false, detail: `${hit.path}:${String(hit.line)}: ${hit.detail}` } : { ok: true };
}

function checkVaxUi04(state: UiParityVaccineState): { readonly ok: boolean; readonly detail?: string } {
  const hit = scanApexLiveHostBypass(state.sourceFiles, state.canonicalLiveHostHelper).findings[0];
  return hit ? { ok: false, detail: `${hit.path}:${String(hit.line)}: ${hit.detail}` } : { ok: true };
}

const VAX05_CODES = new Set([
  'MISSING_VIEWPORT_COVERAGE', 'MISSING_THEME_COVERAGE', 'MISSING_MATRIX_CELL',
  'MISSING_EMBEDDED_SURFACE', 'STANDALONE_CHROME_LEAKED', 'EMBEDDED_IFRAME_INVISIBLE',
]);
const VAX06_CODES = new Set(['EMPTY_TRACE', 'CHECKPOINT_FAILED', 'FALSE_GREEN_SUMMARY', 'MISSING_PROVENANCE', 'VIEWPORT_DIMENSION_MISMATCH']);

function checkVaxUi05(state: UiParityVaccineState): { readonly ok: boolean; readonly detail?: string } {
  const hit = assertMatrixTrace(state.trace, { requireEmbeddedHost: state.requireEmbeddedHost ?? true }).failures.find((f) => VAX05_CODES.has(f.code));
  return hit ? { ok: false, detail: hit.detail } : { ok: true };
}

function checkVaxUi06(state: UiParityVaccineState): { readonly ok: boolean; readonly detail?: string } {
  const hit = assertMatrixTrace(state.trace, { requireEmbeddedHost: false }).failures.find((f) => VAX06_CODES.has(f.code));
  return hit ? { ok: false, detail: hit.detail } : { ok: true };
}

const STATIC_UI_PARITY_VACCINES: readonly ScarVaccine<UiParityVaccineState>[] = [
  {
    id: 'VAX-UI-01', scarOrigin: 'SCAR-UI-CASCADE-01',
    invariant: 'Body stylesheet links require a <head> @layer order anchor ahead of stylesheets',
    brokenFixture: { ...CLEAN, html: '<html><head><title>App</title></head><body><link rel="stylesheet" href="/assets/app.css"></body></html>' },
    fixedFixture: CLEAN, check: checkVaxUi01,
  },
  {
    id: 'VAX-UI-02', scarOrigin: 'SCAR-UI-IMPORT-02',
    invariant: 'No unexpanded relative @import inside or after an @layer block',
    brokenFixture: { ...CLEAN, cssFiles: [{ name: 'src/styles/app.css', content: "@layer kit {\n  @import './tokens.css';\n}\n" }] },
    fixedFixture: CLEAN, check: checkVaxUi02,
  },
  {
    id: 'VAX-UI-03', scarOrigin: 'SCAR-UI-HOSTFLAG-03',
    invariant: 'Browser host-gated live feature flags must default to true on localhost without query params',
    brokenFixture: {
      ...CLEAN,
      sourceFiles: [{
        path: 'src/flags/shell.ts',
        content: "const LIVE_HOSTS = new Set(['prod.example.com']);\nconst ON_LIVE = true;\nexport const isNewShellEnabled = (): boolean => {\n"
          + "  if (LIVE_HOSTS.has(window.location.hostname)) return ON_LIVE;\n  return new URLSearchParams(window.location.search).get('shell') === '1';\n};",
      }],
    },
    fixedFixture: CLEAN, check: checkVaxUi03,
  },
  {
    id: 'VAX-UI-04', scarOrigin: 'SCAR-UI-APEXHOST-04',
    invariant: 'LIVE-list suffix matching must go through canonical isLiveHost() so DEV subdomains are preserved',
    brokenFixture: {
      ...CLEAN,
      sourceFiles: [{
        path: 'src/env/check.ts',
        content: "export const isProd = (host: string, live: readonly string[]) => live.some((h) => host === h || host.endsWith('.' + h));\n",
      }],
    },
    fixedFixture: CLEAN, check: checkVaxUi04,
  },
];

const TRACE_UI_PARITY_VACCINES: readonly ScarVaccine<UiParityVaccineState>[] = [
  {
    id: 'VAX-UI-05', scarOrigin: 'SCAR-UI-EMBED-05',
    invariant: 'Verification must cover full desktop/mobile x dark/light matrix on embedded-in-host without leaked chrome',
    brokenFixture: {
      ...CLEAN, requireEmbeddedHost: true,
      trace: {
        summaryVerdict: 'PASS',
        checkpoints: [{
          id: 'standalone-desktop-dark', viewport: 'desktop', theme: 'dark', pass: true,
          measuredWidth: 1440, measuredHeight: 900, url: 'https://app.example.test', screenshotSha256: VALID_SHA,
          surfaceMode: 'standalone', standaloneChromeVisible: true, iframeVisible: false,
        }],
      },
    },
    fixedFixture: CLEAN, check: checkVaxUi05,
  },
  {
    id: 'VAX-UI-06', scarOrigin: 'SCAR-UI-TRACE-06',
    invariant: 'Verification summary must never claim PASS on failing or provenance-free trace checkpoints',
    brokenFixture: {
      ...CLEAN,
      trace: { summaryVerdict: 'PASS', claimedPass: true, checkpoints: [...CLEAN.trace.checkpoints.slice(0, 3), mkCleanCheckpoint('mobile', 'light', false)] },
    },
    fixedFixture: CLEAN, check: checkVaxUi06,
  },
];

export const UI_PARITY_VACCINES: readonly ScarVaccine<UiParityVaccineState>[] = [...STATIC_UI_PARITY_VACCINES, ...TRACE_UI_PARITY_VACCINES];

function walkRepo(root: string, dir: string, htmlFiles: UiParityHtmlFile[], cssFiles: CssFileInput[], sourceFiles: StaticSourceFile[]): void {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name.toLowerCase())) continue;
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) { walkRepo(root, abs, htmlFiles, cssFiles, sourceFiles); continue; }
    if (!ent.isFile()) continue;
    const rel = relative(root, abs).replaceAll('\\', '/');
    if (TEST_FILE_RE.test(rel)) continue;
    if (/\.html?$/i.test(ent.name)) htmlFiles.push({ name: rel, content: readFileSync(abs, 'utf8') });
    else if (/\.css$/i.test(ent.name)) cssFiles.push({ name: rel, content: readFileSync(abs, 'utf8') });
    else if (/\.(?:ts|tsx|mts|js|jsx|mjs)$/i.test(ent.name)) sourceFiles.push({ path: rel, content: readFileSync(abs, 'utf8') });
  }
}

function parseCheckpoint(raw: unknown): MatrixCheckpoint | null {
  if (!isRecord(raw) || typeof raw['viewport'] !== 'string' || typeof raw['theme'] !== 'string') return null;
  const s = raw['surfaceMode'];
  const surfaceMode = s === 'standalone' || s === 'embedded-in-host' ? s : undefined;
  return {
    viewport: raw['viewport'], theme: raw['theme'], pass: raw['pass'] === true,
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

function readTraceFile(path: string): MatrixTrace {
  const parsed = parseJson(readFileSync(path, 'utf8'));
  if (!isRecord(parsed) || !Array.isArray(parsed['checkpoints'])) return { checkpoints: [] };
  const checkpoints = parsed['checkpoints'].map(parseCheckpoint).filter((c): c is MatrixCheckpoint => c !== null);
  const v = parsed['summaryVerdict'];
  return {
    checkpoints,
    ...(typeof parsed['claimedPass'] === 'boolean' ? { claimedPass: parsed['claimedPass'] } : {}),
    ...(v === 'PASS' || v === 'FAIL' ? { summaryVerdict: v } : {}),
  };
}

/** Scan a repository checkout into a real `UiParityVaccineState` (HTML shells, CSS, source files, optional trace receipt). */
export function scanUiParityState(repoRoot: string, opts: { readonly tracePath?: string; readonly requireEmbeddedHost?: boolean } = {}): UiParityVaccineState {
  const root = resolve(repoRoot);
  const htmlFiles: UiParityHtmlFile[] = [];
  const cssFiles: CssFileInput[] = [];
  const sourceFiles: StaticSourceFile[] = [];
  if (existsSync(root)) walkRepo(root, root, htmlFiles, cssFiles, sourceFiles);
  const defaultTrace = join(root, '.siso', 'ui-matrix-trace.json');
  const traceFile = opts.tracePath ? resolve(opts.tracePath) : (existsSync(defaultTrace) ? defaultTrace : null);
  const trace = traceFile && existsSync(traceFile) ? readTraceFile(traceFile) : { checkpoints: [] };
  return {
    html: htmlFiles[0]?.content ?? '', htmlFiles, cssFiles, sourceFiles, trace,
    ...(opts.requireEmbeddedHost === undefined ? {} : { requireEmbeddedHost: opts.requireEmbeddedHost }),
  };
}

/** Execute all 6 UI parity vaccines (mandatory broken/fixed self-tests + target check) against `state`. */
export function runUiParityVaccines(state: UiParityVaccineState): VaccineSuiteReport { return runVaccineSuite(UI_PARITY_VACCINES, state); }

/** Execute the 4 static UI parity vaccines (VAX-UI-01..04, no browser trace needed) against `state`. */
export function runStaticUiParityVaccines(state: UiParityVaccineState): VaccineSuiteReport { return runVaccineSuite(STATIC_UI_PARITY_VACCINES, state); }

const STYLE_KINDS: Readonly<Record<string, ControlStyleRole>> = {
  'primary-button': 'primary-button', 'bordered-input': 'bordered-input', 'selected-card': 'selected-card',
};
const strField = (r: Record<string, unknown>, k: string): string => (typeof r[k] === 'string' ? r[k] : '');

function parseControlSamples(raw: unknown): ComputedControlSample[] {
  if (!Array.isArray(raw)) return [];
  const out: ComputedControlSample[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item['selector'] !== 'string' || typeof item['role'] !== 'string') continue;
    const role = STYLE_KINDS[item['role']];
    if (role !== undefined) {
      out.push({
        selector: item['selector'], role, backgroundColor: strField(item, 'backgroundColor'),
        borderRadius: strField(item, 'borderRadius'), paddingLeft: strField(item, 'paddingLeft'), borderWidth: strField(item, 'borderWidth'),
      });
    }
  }
  return out;
}

function parseLayoutSamples(raw: unknown): ViewportLayoutSample[] {
  if (!Array.isArray(raw)) return [];
  const out: ViewportLayoutSample[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item['viewport'] !== 'string' || typeof item['route'] !== 'string') continue;
    if (typeof item['clientWidth'] !== 'number' || typeof item['scrollWidth'] !== 'number') continue;
    const elements: OffscreenClipMeasurement[] = Array.isArray(item['elements']) ? item['elements'].flatMap((el) => (
      isRecord(el) && typeof el['selector'] === 'string' && typeof el['left'] === 'number' && typeof el['right'] === 'number'
        ? [{ selector: el['selector'], left: el['left'], right: el['right'] }] : []
    )) : [];
    const tapTargets: TapTargetMeasurement[] = Array.isArray(item['tapTargets']) ? item['tapTargets'].flatMap((t) => (
      isRecord(t) && typeof t['selector'] === 'string' && typeof t['width'] === 'number' && typeof t['height'] === 'number'
        ? [{ selector: t['selector'], width: t['width'], height: t['height'] }] : []
    )) : [];
    out.push({ viewport: item['viewport'], route: item['route'], clientWidth: item['clientWidth'], scrollWidth: item['scrollWidth'], elements, tapTargets });
  }
  return out;
}

export interface MatrixBundleReport {
  readonly ok: boolean; readonly matrix: ReturnType<typeof assertMatrixTrace>;
  readonly controls?: readonly ResetRegressionViolation[]; readonly layout?: readonly LayoutFailure[];
}

/** Validate a matrix trace JSON file (plus optional `controls` and `layout` arrays inside the receipt). */
export function auditMatrixReceiptFile(tracePath: string, requireEmbeddedHost = false): MatrixBundleReport {
  const abs = resolve(tracePath);
  const parsed = parseJson(readFileSync(abs, 'utf8'));
  const matrix = assertMatrixTrace(readTraceFile(abs), { requireEmbeddedHost });
  const controlSamples = isRecord(parsed) ? parseControlSamples(parsed['controls']) : [];
  const layoutSamples = isRecord(parsed) ? parseLayoutSamples(parsed['layout']) : [];
  const controlRes = controlSamples.length > 0 ? auditResetCascadeRegression(controlSamples) : null;
  const layoutRes = layoutSamples.length > 0 ? auditViewportLayout(layoutSamples) : null;
  return {
    ok: matrix.ok && (controlRes === null || controlRes.ok) && (layoutRes === null || layoutRes.ok), matrix,
    ...(controlRes ? { controls: controlRes.violations } : {}), ...(layoutRes ? { layout: layoutRes.failures } : {}),
  };
}

export interface RepoUiAuditReport {
  readonly ok: boolean; readonly repo: string;
  readonly layerViolations: readonly LayerOrderViolation[]; readonly hostFlagFindings: readonly StaticScanFinding[];
  readonly apexBypassFindings: readonly StaticScanFinding[]; readonly matrixFailures: readonly MatrixFailure[];
  readonly controlViolations: readonly ResetRegressionViolation[]; readonly layoutFailures: readonly LayoutFailure[];
}

/** Run all UI parity guards (CSS layers, host-gated flags, apex bypass, optional trace/controls/layout) on `repoRoot`. */
export function auditRepoUi(repoRoot: string, opts: { readonly tracePath?: string; readonly requireEmbeddedHost?: boolean } = {}): RepoUiAuditReport {
  const state = scanUiParityState(repoRoot, opts);
  const layerViolations: LayerOrderViolation[] = [];
  for (const entry of htmlEntriesOf(state)) {
    const res = auditHtmlLayerOrder(entry.content, scopeCssFilesForHtml(entry, state.cssFiles), { htmlPath: entry.name });
    layerViolations.push(...res.violations.filter((v) => v.code !== 'UNEXPANDED_RELATIVE_IMPORT_IN_OR_AFTER_LAYER'));
  }
  if (state.cssFiles.length > 0) {
    layerViolations.push(...auditHtmlLayerOrder('', state.cssFiles).violations.filter((v) => v.code === 'UNEXPANDED_RELATIVE_IMPORT_IN_OR_AFTER_LAYER'));
  }
  const hostFlagFindings = scanHostGatedFlags(state.sourceFiles).findings;
  const apexBypassFindings = scanApexLiveHostBypass(state.sourceFiles, state.canonicalLiveHostHelper).findings;
  const receipt = opts.tracePath ? auditMatrixReceiptFile(opts.tracePath, opts.requireEmbeddedHost === true) : null;
  const matrixFailures = receipt ? receipt.matrix.failures : [];
  const controlViolations = receipt?.controls ?? [];
  const layoutFailures = receipt?.layout ?? [];
  const ok = layerViolations.length === 0 && hostFlagFindings.length === 0 && apexBypassFindings.length === 0
    && matrixFailures.length === 0 && controlViolations.length === 0 && layoutFailures.length === 0;
  return { ok, repo: resolve(repoRoot), layerViolations, hostFlagFindings, apexBypassFindings, matrixFailures, controlViolations, layoutFailures };
}
