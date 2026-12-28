// embed-shell-matrix: hard-fail UI verification matrix validator (Cartesian viewport x theme x embedded-host
// surface, non-forgeable provenance, layout/overflow/tap-target audit) plus static scanners catching browser
// host-gated localhost traps and hand-rolled LIVE-list apex suffix bypasses.

export const REQUIRED_VIEWPORTS = ['desktop', 'mobile'] as const;
export const REQUIRED_THEMES = ['dark', 'light'] as const;
export const MIN_MOBILE_TAP_TARGET_PX = 44;

const DESKTOP_DIM = { width: 1440, height: 900 } as const;
const MOBILE_DIM = { width: 390, height: 844 } as const;
const TABLET_DIM = { width: 768, height: 1024 } as const;
export const VIEWPORT_DIMENSIONS = { desktop: DESKTOP_DIM, mobile: MOBILE_DIM, tablet: TABLET_DIM } as const;

export type RequiredViewport = (typeof REQUIRED_VIEWPORTS)[number];
export type KnownViewport = keyof typeof VIEWPORT_DIMENSIONS;
export type RequiredTheme = (typeof REQUIRED_THEMES)[number];
export type SurfaceMode = 'standalone' | 'embedded-in-host';

export interface MatrixCheckpoint {
  readonly id?: string; readonly route?: string; readonly viewport: string; readonly theme: string; readonly pass: boolean;
  readonly measuredWidth?: number; readonly measuredHeight?: number; readonly url?: string; readonly screenshotSha256?: string;
  readonly surfaceMode?: SurfaceMode; readonly standaloneChromeVisible?: boolean; readonly iframeVisible?: boolean; readonly detail?: string;
}
export interface MatrixTrace {
  readonly checkpoints: readonly MatrixCheckpoint[]; readonly claimedPass?: boolean; readonly summaryVerdict?: 'PASS' | 'FAIL';
}
export interface MatrixTraceOptions {
  readonly requireEmbeddedHost?: boolean;
  readonly requiredViewports?: readonly string[];
  readonly requiredThemes?: readonly string[];
  readonly requiredRoutes?: readonly string[];
}
export type MatrixFailureCode =
  | 'EMPTY_TRACE' | 'CHECKPOINT_FAILED' | 'FALSE_GREEN_SUMMARY' | 'MISSING_PROVENANCE' | 'VIEWPORT_DIMENSION_MISMATCH'
  | 'MISSING_ROUTE_COVERAGE' | 'MISSING_VIEWPORT_COVERAGE' | 'MISSING_THEME_COVERAGE' | 'MISSING_MATRIX_CELL'
  | 'MISSING_EMBEDDED_SURFACE' | 'STANDALONE_CHROME_LEAKED' | 'EMBEDDED_IFRAME_INVISIBLE';
export interface MatrixFailure { readonly code: MatrixFailureCode; readonly checkpointId?: string; readonly detail: string; readonly fix: string }
export interface MatrixTraceResult {
  readonly ok: boolean; readonly totalCheckpoints: number; readonly passedCheckpoints: number; readonly failures: readonly MatrixFailure[];
}

export interface TapTargetMeasurement { readonly selector: string; readonly width: number; readonly height: number }
export interface OffscreenClipMeasurement { readonly selector: string; readonly left: number; readonly right: number }
export interface ViewportLayoutSample {
  readonly viewport: string; readonly route: string; readonly clientWidth: number; readonly scrollWidth: number;
  readonly elements?: readonly OffscreenClipMeasurement[]; readonly tapTargets?: readonly TapTargetMeasurement[];
}
export type LayoutFailureCode = 'EMPTY_LAYOUT_SAMPLES' | 'HORIZONTAL_OVERFLOW' | 'OFFSCREEN_CLIPPING' | 'TAP_TARGET_TOO_SMALL';
export interface LayoutFailure { readonly code: LayoutFailureCode; readonly where: string; readonly detail: string; readonly fix: string }
export interface ViewportLayoutAuditResult { readonly ok: boolean; readonly checked: number; readonly failures: readonly LayoutFailure[] }

export interface StaticSourceFile { readonly path: string; readonly content: string }
export type StaticScanRule = 'HOST_GATED_LOCALHOST_TRAP' | 'APEX_LIVE_HOST_BYPASS';
export interface StaticScanFinding {
  readonly rule: StaticScanRule; readonly path: string; readonly line: number; readonly snippet: string; readonly detail: string; readonly fix: string;
}
export interface StaticScanResult { readonly ok: boolean; readonly scannedFiles: number; readonly findings: readonly StaticScanFinding[] }

const SHA256_RE = /^[0-9a-f]{64}$/i;
const HTTP_URL_RE = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;

const mkFailure = (code: MatrixFailureCode, detail: string, fix: string, checkpointId?: string): MatrixFailure =>
  (checkpointId === undefined ? { code, detail, fix } : { code, checkpointId, detail, fix });
const mkLayoutFailure = (code: LayoutFailureCode, where: string, detail: string, fix: string): LayoutFailure => ({ code, where, detail, fix });
const mkScanFinding = (rule: StaticScanRule, path: string, line: number, snippet: string, detail: string, fix: string): StaticScanFinding =>
  ({ rule, path, line, snippet, detail, fix });

function expectedWidthOf(viewport: string): number | null {
  if (viewport === 'desktop') return VIEWPORT_DIMENSIONS.desktop.width;
  if (viewport === 'mobile') return VIEWPORT_DIMENSIONS.mobile.width;
  if (viewport === 'tablet') return VIEWPORT_DIMENSIONS.tablet.width;
  return null;
}

function validateCheckpointProvenance(cp: MatrixCheckpoint, label: string, failures: MatrixFailure[]): void {
  const missing: string[] = [];
  if (typeof cp.measuredWidth !== 'number' || !Number.isInteger(cp.measuredWidth) || cp.measuredWidth <= 0) missing.push('measuredWidth');
  if (typeof cp.measuredHeight !== 'number' || !Number.isInteger(cp.measuredHeight) || cp.measuredHeight <= 0) missing.push('measuredHeight');
  if (typeof cp.url !== 'string' || !HTTP_URL_RE.test(cp.url)) missing.push('url');
  if (typeof cp.screenshotSha256 !== 'string' || !SHA256_RE.test(cp.screenshotSha256)) missing.push('screenshotSha256');
  if (missing.length > 0) {
    failures.push(mkFailure(
      'MISSING_PROVENANCE',
      `checkpoint "${label}" is missing valid provenance: ${missing.join(', ')}`,
      'Record real browser measuredWidth, measuredHeight, http(s) url, and 64-hex screenshotSha256 on every checkpoint.',
      label,
    ));
    return;
  }
  const wantWidth = expectedWidthOf(cp.viewport);
  if (wantWidth !== null && cp.measuredWidth !== wantWidth) {
    failures.push(mkFailure(
      'VIEWPORT_DIMENSION_MISMATCH',
      `checkpoint "${label}" measuredWidth=${String(cp.measuredWidth)} does not match ${cp.viewport} (${String(wantWidth)}px)`,
      `Capture "${cp.viewport}" at exactly ${String(wantWidth)}px width before marking it clean.`,
      label,
    ));
  }
}

function checkCoverage(
  passing: readonly MatrixCheckpoint[],
  requiredViewports: readonly string[],
  requiredThemes: readonly string[],
  requireEmbeddedHost: boolean,
  failures: MatrixFailure[],
  route?: string,
): void {
  const prefix = route === undefined ? '' : `route "${route}" `;
  const fixSuffix = route === undefined ? '' : ` on route "${route}"`;
  for (const vp of requiredViewports) {
    if (!passing.some((cp) => cp.viewport === vp)) {
      failures.push(mkFailure(
        'MISSING_VIEWPORT_COVERAGE', `${prefix}required viewport "${vp}" has 0 passing checkpoints`,
        `Capture and pass checkpoints at viewport "${vp}"${fixSuffix}.`,
      ));
    }
  }
  for (const theme of requiredThemes) {
    if (!passing.some((cp) => cp.theme === theme)) {
      failures.push(mkFailure(
        'MISSING_THEME_COVERAGE', `${prefix}required theme "${theme}" has 0 passing checkpoints`,
        `Capture and pass checkpoints in theme "${theme}"${fixSuffix}.`,
      ));
    }
  }
  for (const vp of requiredViewports) {
    for (const theme of requiredThemes) {
      if (!passing.some((cp) => cp.viewport === vp && cp.theme === theme)) {
        failures.push(mkFailure(
          'MISSING_MATRIX_CELL', `${prefix}matrix cell "${vp}/${theme}" has 0 passing checkpoints`,
          `Cover full Cartesian product by passing "${vp}/${theme}"${fixSuffix}.`,
        ));
      }
    }
  }
  if (requireEmbeddedHost) {
    for (const vp of requiredViewports) {
      if (!passing.some((cp) => cp.viewport === vp && cp.surfaceMode === 'embedded-in-host')) {
        failures.push(mkFailure(
          'MISSING_EMBEDDED_SURFACE',
          route === undefined
            ? `requireEmbeddedHost enabled, but viewport "${vp}" has 0 passing embedded-in-host checkpoints`
            : `requireEmbeddedHost enabled, but route "${route}" viewport "${vp}" has 0 passing embedded-in-host checkpoints`,
          `Verify viewport "${vp}"${fixSuffix} inside surfaceMode="embedded-in-host" instead of standalone-only routes.`,
        ));
      }
    }
  }
}

/** Validate a UI verification trace: full viewport x theme x embedded-host Cartesian matrix + provenance. */
export function assertMatrixTrace(trace: MatrixTrace, opts: MatrixTraceOptions = {}): MatrixTraceResult {
  const requiredViewports = opts.requiredViewports ?? REQUIRED_VIEWPORTS;
  const requiredThemes = opts.requiredThemes ?? REQUIRED_THEMES;
  const requiredRoutes = opts.requiredRoutes !== undefined && opts.requiredRoutes.length > 0
    ? [...new Set(opts.requiredRoutes)]
    : undefined;
  const requireEmbeddedHost = opts.requireEmbeddedHost === true;
  const failures: MatrixFailure[] = [];
  const total = trace.checkpoints.length;
  const passed = trace.checkpoints.filter((cp) => cp.pass === true).length;

  if (total === 0) {
    failures.push(mkFailure(
      'EMPTY_TRACE', 'verification trace contains 0 checkpoints (vacuous pass refused)',
      'Run live browser checkpoints across required viewports and themes.',
    ));
  }

  for (const [index, cp] of trace.checkpoints.entries()) {
    const label = cp.id ?? cp.route ?? `checkpoint#${String(index + 1)}`;
    validateCheckpointProvenance(cp, label, failures);
    if (cp.pass !== true) {
      const suffix = cp.detail ? `: ${cp.detail}` : '';
      failures.push(mkFailure(
        'CHECKPOINT_FAILED', `checkpoint "${label}" (${cp.viewport}/${cp.theme}) failed${suffix}`,
        'Fix the failing checkpoint and re-run until pass=true.', label,
      ));
    }
  }

  if ((trace.claimedPass === true || trace.summaryVerdict === 'PASS') && (total === 0 || passed < total)) {
    failures.push(mkFailure(
      'FALSE_GREEN_SUMMARY',
      `summary claimed PASS with ${String(passed)}/${String(total)} passing checkpoints`,
      'Derive summary verdicts strictly from assertMatrixTrace(trace).ok.',
    ));
  }

  const passing = trace.checkpoints.filter((cp) => cp.pass === true);
  if (requiredRoutes === undefined) {
    checkCoverage(passing, requiredViewports, requiredThemes, requireEmbeddedHost, failures);
  } else {
    for (const route of requiredRoutes) {
      const routePassing = passing.filter((cp) => cp.route === route);
      if (routePassing.length === 0) {
        failures.push(mkFailure(
          'MISSING_ROUTE_COVERAGE',
          `required route "${route}" has 0 passing checkpoints`,
          `Capture and pass checkpoints for route "${route}" across all required viewports and themes.`,
        ));
        continue;
      }
      checkCoverage(routePassing, requiredViewports, requiredThemes, requireEmbeddedHost, failures, route);
    }
  }

  if (requireEmbeddedHost) {
    for (const [index, cp] of trace.checkpoints.entries()) {
      const label = cp.id ?? cp.route ?? `checkpoint#${String(index + 1)}`;
      if (cp.standaloneChromeVisible === true) {
        failures.push(mkFailure(
          'STANDALONE_CHROME_LEAKED',
          `checkpoint "${label}" leaked standalone shell chrome while requireEmbeddedHost is enabled`,
          'Hide standalone navigation rails and headers inside embedded host mode.',
          label,
        ));
      }
      if (cp.surfaceMode === 'embedded-in-host' && cp.iframeVisible !== true) {
        failures.push(mkFailure(
          'EMBEDDED_IFRAME_INVISIBLE',
          `embedded checkpoint "${label}" reported iframeVisible=${String(cp.iframeVisible)} (possible opacity:0 origin mismatch)`,
          'Fix embedded host origin allowlist so the host iframe remains visible (opacity > 0).',
          label,
        ));
      }
    }
  }

  return { ok: failures.length === 0, totalCheckpoints: total, passedCheckpoints: passed, failures };
}

/** Hard-fail wrapper around `assertMatrixTrace` that throws an Error listing every violation. */
export function requireCleanMatrixTrace(trace: MatrixTrace, opts: MatrixTraceOptions = {}): MatrixTraceResult {
  const result = assertMatrixTrace(trace, opts);
  if (!result.ok) {
    const lines = result.failures.map((f) => `- [${f.code}] ${f.detail}`);
    throw new Error(`embed-shell-matrix failed (${String(result.failures.length)} violation(s)):\n${lines.join('\n')}`);
  }
  return result;
}

/** Audit live-browser viewport layout geometry: horizontal overflow, off-screen clipping, and mobile tap targets (< 44px). */
export function auditViewportLayout(samples: readonly ViewportLayoutSample[]): ViewportLayoutAuditResult {
  if (samples.length === 0) {
    const empty = mkLayoutFailure(
      'EMPTY_LAYOUT_SAMPLES', '<none>', 'received 0 viewport layout samples (vacuous pass refused)',
      'Collect DOM scrollWidth/clientWidth/rect probes across viewports.',
    );
    return { ok: false, checked: 0, failures: [empty] };
  }
  const failures: LayoutFailure[] = [];
  for (const s of samples) {
    const where = `${s.viewport}:${s.route}`;
    if (s.scrollWidth > s.clientWidth) {
      failures.push(mkLayoutFailure(
        'HORIZONTAL_OVERFLOW', where,
        `horizontal overflow on ${where}: scrollWidth=${String(s.scrollWidth)}px > clientWidth=${String(s.clientWidth)}px`,
        'Eliminate overflow-x by constraining container widths, grids, or long unbroken text.',
      ));
    }
    for (const el of s.elements ?? []) {
      if (el.left < 0 || el.right > s.clientWidth) {
        failures.push(mkLayoutFailure(
          'OFFSCREEN_CLIPPING', `${where} (${el.selector})`,
          `element "${el.selector}" clipped off-screen (left=${String(el.left)}px, right=${String(el.right)}px, clientWidth=${String(s.clientWidth)}px)`,
          'Keep interactive and content rects inside [0, clientWidth].',
        ));
      }
    }
    const isMobile = s.viewport === 'mobile' || s.clientWidth <= 480;
    if (isMobile) {
      for (const t of s.tapTargets ?? []) {
        if (t.width < MIN_MOBILE_TAP_TARGET_PX || t.height < MIN_MOBILE_TAP_TARGET_PX) {
          failures.push(mkLayoutFailure(
            'TAP_TARGET_TOO_SMALL', `${where} (${t.selector})`,
            `mobile tap target "${t.selector}" is ${String(t.width)}x${String(t.height)}px (< ${String(MIN_MOBILE_TAP_TARGET_PX)}px minimum)`,
            `Expand tap target "${t.selector}" to at least ${String(MIN_MOBILE_TAP_TARGET_PX)}x${String(MIN_MOBILE_TAP_TARGET_PX)}px on mobile viewports.`,
          ));
        }
      }
    }
  }
  return { ok: failures.length === 0, checked: samples.length, failures };
}

const CODE_IN_STRING_RE = /\b(?:return|const|let|var|export|function|import)\b|=>|;/;

function stripJsCommentsPreserveLines(src: string): string {
  const out: string[] = [];
  for (let i = 0; i < src.length; i++) {
    const ch = src[i] ?? '';
    const next = src[i + 1] ?? '';
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      let j = i + 1;
      while (j < src.length && src[j] !== q) { j += src[j] === '\\' ? 2 : 1; }
      const raw = src.slice(i, Math.min(j + 1, src.length));
      out.push(CODE_IN_STRING_RE.test(raw) ? raw.replace(/[^\n]/g, ' ') : raw);
      i = j;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') { out.push(' '); i++; }
      if (i < src.length) out.push('\n');
      continue;
    }
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { out.push(src[i] === '\n' ? '\n' : ' '); i++; }
      out.push(' ', ' ');
      i++;
      continue;
    }
    out.push(ch);
  }
  return out.join('');
}

const lineAt = (text: string, index: number): number => text.slice(0, index).split('\n').length;
const lineTextAt = (text: string, line: number): string => (text.split('\n')[line - 1] ?? '').trim();

const BROWSER_GLOBAL_RE = /\b(?:window|document)\b|\blocation\s*\??\.\s*(?:hostname|host|search)\b/;
const HOST_SET_CHECK_RE = /\b(?:LIVE_HOSTS|PROD_HOSTS|PRODUCTION_HOSTS)\s*\.\s*(?:has|includes)\s*\(/;
const LIVE_INCLUDES_LOC_RE = /\b(?:live|liveHosts|prodHosts|LIVE_HOSTS|PROD_HOSTS)\s*\.\s*(?:has|includes)\s*\([^)]*location\s*\??\.\s*hostname/;
const LOC_EQ_PROD_RE = /\blocation\s*\??\.\s*hostname\s*===\s*['"][^'"]+\.[a-z]{2,}['"]/i;
const LOCAL_HOST_PARITY_RE = /(?:===|!==|includes|has|endsWith|new\s+Set|\[)\s*\(?\s*['"](?:localhost|127\.0\.0\.1|\.test)['"]|\bisLocalHost\b/;
const EXPLICIT_LOCAL_FALSE_RE = /(?:localhost|127\.0\.0\.1|\.test)[^\n;{}]*\)\s*(?:\{\s*)?return\s+false\b|!\s*\(?\s*(?:isLocal|isLoopback|isDevHost)\b/;

/**
 * Scan browser-side files for hostname-gated production-on feature switches whose default on
 * `localhost`/`127.0.0.1`/`.test` without query params is NOT `true` (query overrides like `?flag=1` do not exempt!).
 */
export function scanHostGatedFlags(files: readonly StaticSourceFile[]): StaticScanResult {
  const findings: StaticScanFinding[] = [];
  for (const file of files) {
    const code = stripJsCommentsPreserveLines(file.content);
    if (!BROWSER_GLOBAL_RE.test(code)) continue;
    const hit = HOST_SET_CHECK_RE.exec(code) ?? LIVE_INCLUDES_LOC_RE.exec(code) ?? LOC_EQ_PROD_RE.exec(code);
    if (hit === null) continue;
    if (LOCAL_HOST_PARITY_RE.test(code) && !EXPLICIT_LOCAL_FALSE_RE.test(code)) continue;
    const line = lineAt(code, hit.index);
    findings.push(mkScanFinding(
      'HOST_GATED_LOCALHOST_TRAP', file.path, line, lineTextAt(file.content, line),
      'browser host-gated live flag defaults false on localhost/127.0.0.1/.test without query params',
      'Default the feature flag to true on localhost, 127.0.0.1, and *.test so local/CI verification matches LIVE.',
    ));
  }
  return { ok: findings.length === 0, scannedFiles: files.length, findings };
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const CANONICAL_PATH_RE = /(?:^|\/)live-hosts?\.[cm]?[jt]sx?$/i;
const EXACT_APEX_GUARD_RE = /\b(?:exactOnly|exact\.has|apexesFromGates|split\s*\(\s*['"]\.['"]\s*\)\.length|startsWith\s*\(\s*['"]dev\.)/;

function isCanonicalLiveHostFile(path: string, code: string, canonicalHelper: string): boolean {
  const esc = escapeRegExp(canonicalHelper);
  const defines = new RegExp(`\\b(?:function\\s+${esc}\\s*\\(|(?:const|let|var)\\s+${esc}\\s*(?::[^=]+)?=)`).test(code);
  if (!defines || !EXACT_APEX_GUARD_RE.test(code)) return false;
  return canonicalHelper !== 'isLiveHost' || CANONICAL_PATH_RE.test(path);
}

const LIVE_LIST_EXPR = '(?:live|liveHosts|liveList|liveDomains|liveDeny|denyList|neverHosts|prodHosts|LIVE_HOSTS|liveDenyList\\s*\\([^)]*\\))';
const SUFFIX_END_EXPR = '(?:\\.endsWith\\s*\\(\\s*(?:[\'"]\\.[\'"]\\s*\\+\\s*[\\w$.]+|`\\.\\$\\{[^}]+\\}`)\\s*\\)|\\bmatches\\s*\\()';
const LIVE_COLLECTION_BYPASS_RE = new RegExp(`\\b${LIVE_LIST_EXPR}\\s*\\.\\s*(?:some|find|filter|every)\\s*\\([^;\\n]*${SUFFIX_END_EXPR}`, 'g');
const LIVE_LOOP_HEAD_RE = new RegExp(`\\bfor\\s*\\(\\s*(?:const|let|var)\\s+([\\w$]+)\\s+of\\s+${LIVE_LIST_EXPR}\\s*\\)`, 'g');
const LIVE_SOURCE_RE = /\b(?:liveHosts|liveDenyList|SISO_LIVE_HOSTS|neverHosts|LIVE_HOSTS|liveApex|liveDomains|liveList)\b/;
const LIVE_REGEX_BYPASS_RE = /new\s+RegExp\s*\([^)\n]*\(\s*\^\s*\|\s*\\\\?\.\s*\)[^)\n]*\)\s*\.\s*test\s*\(/g;

/**
 * Scan source files for hand-rolled suffix checks against LIVE-host deny lists (`live`, `liveHosts`, `liveDenyList`,
 * `SISO_LIVE_HOSTS`, `neverHosts`) outside the canonical exact-apex helper, avoiding false positives on generic domain lists.
 */
export function scanApexLiveHostBypass(files: readonly StaticSourceFile[], canonicalHelper = 'isLiveHost'): StaticScanResult {
  const findings: StaticScanFinding[] = [];
  for (const file of files) {
    const code = stripJsCommentsPreserveLines(file.content);
    if (isCanonicalLiveHostFile(file.path, code, canonicalHelper)) continue;
    const seenLines = new Set<number>();
    const add = (idx: number): void => {
      const line = lineAt(code, idx);
      if (seenLines.has(line)) return;
      seenLines.add(line);
      findings.push(mkScanFinding(
        'APEX_LIVE_HOST_BYPASS', file.path, line, lineTextAt(file.content, line),
        `hand-rolled LIVE-list suffix match bypasses canonical ${canonicalHelper}() and can drop DEV subdomains`,
        `Call canonical ${canonicalHelper}() instead of suffix-matching LIVE deny lists directly.`,
      ));
    };

    LIVE_COLLECTION_BYPASS_RE.lastIndex = 0;
    for (const m of code.matchAll(LIVE_COLLECTION_BYPASS_RE)) add(m.index);

    LIVE_LOOP_HEAD_RE.lastIndex = 0;
    for (const m of code.matchAll(LIVE_LOOP_HEAD_RE)) {
      const v = escapeRegExp(m[1] ?? '');
      const endsRe = new RegExp(`\\.endsWith\\s*\\(\\s*(?:['"]\\.['"]\\s*\\+\\s*${v}|\`\\.\\$\\{${v}\\}\`)\\s*\\)`);
      const after = code.slice(m.index);
      const hit = endsRe.exec(after);
      if (hit) add(m.index + hit.index);
    }

    if (LIVE_SOURCE_RE.test(code)) {
      LIVE_REGEX_BYPASS_RE.lastIndex = 0;
      for (const m of code.matchAll(LIVE_REGEX_BYPASS_RE)) add(m.index);
    }
  }
  return { ok: findings.length === 0, scannedFiles: files.length, findings };
}
