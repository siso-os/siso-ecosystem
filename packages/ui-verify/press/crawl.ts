// press/crawl: explores every pressable control on each page to a configured depth, resets to a clean state between
// presses, reports full coverage and named omissions, and detects single-build UI faults with exact replay paths.
import { openChrome, type Browser } from '../chrome.ts';
import { decodePng, dominantShare } from '../pixel-diff.ts';
import { Overran, TIME_LIMITS, within, type TimeLimits } from './clock.ts';
import type { NotMeasuredPage } from './impact.ts';
import { ESCAPE, FILL, PressPage, type Found, type Screen, type Shot, type Target } from './page.ts';
import { assertLoopbackOrigin, blockReason, type PressBlockPolicy } from './safety.ts';

export interface PageTarget {
  readonly name: string;
  readonly path: string;
}

export interface PressViewport {
  readonly name?: string | undefined;
  readonly width: number;
  readonly height: number;
  readonly mobile?: boolean | undefined;
}

export interface Slice {
  readonly at: number;
  readonly of: number;
}

export interface Limits {
  readonly depth: number;
  readonly perPage: number;
  readonly perGroup: number;
  readonly opened: number;
  readonly twins: number;
}

export const DEFAULT_LIMITS: Limits = { depth: 3, perPage: 40, perGroup: 6, opened: 14, twins: 2 };
export const EVERY_LIMITS: Limits = { depth: 3, perPage: 1_500, perGroup: 400, opened: 60, twins: 400 };
export const DEFAULT_VIEWPORTS: readonly PressViewport[] = [{ name: 'desktop', width: 1280, height: 800, mobile: false }];

export interface Step {
  readonly page: PageTarget;
  readonly presses: readonly Target[];
}

export interface SeenStep extends Step {
  readonly viewport: string;
  readonly shot: Shot;
}

export type OmittedReason =
  | 'limit:perPage'
  | 'limit:perGroup'
  | 'limit:twins'
  | 'limit:opened'
  | 'limit:depth'
  | 'limit:window-repeat'
  | 'skipped:slice'
  | 'skipped:blocked'
  | 'limit:time'
  | 'seen:pressed-before'
  | 'not-measured';

export interface OmittedControl {
  readonly target: Target;
  readonly path: readonly Target[];
  readonly step: string;
  readonly reason: OmittedReason;
  readonly detail: string;
}

export type PressFaultCode =
  | 'uncaught-error'
  | 'console-error'
  | 'failed-request'
  | 'noop-press'
  | 'unclosable-popup'
  | 'cutoff'
  | 'blank-page'
  | 'zero-pressed'
  | 'signed-out'
  | 'navigation-error'
  | 'press-not-measured'
  | 'time-limit';

export interface PressFault {
  readonly code: PressFaultCode;
  readonly page: PageTarget;
  readonly viewport: string;
  readonly path: readonly Target[];
  readonly step: string;
  readonly detail: string;
}

export type PageCoverageStatus = 'measured' | 'not-measured';

/** One control that is different from every other in the run: whether it was pressed here, and if not, the first reason. */
export interface ControlSeen {
  readonly key: string;
  readonly pressed: boolean;
  readonly why?: OmittedReason | undefined;
}

export interface PagePressReport {
  readonly page: PageTarget;
  readonly viewport: string;
  readonly status: PageCoverageStatus;
  readonly notMeasuredReason?: string | undefined;
  readonly foundCount: number;
  readonly domInteractiveCount: number;
  readonly pressedCount: number;
  readonly stepsRun: number;
  readonly omittedCount: number;
  readonly omitted: readonly OmittedControl[];
  readonly controls?: readonly ControlSeen[] | undefined;
  readonly faults: readonly PressFault[];
  readonly durationMs: number;
}

export interface PressReport {
  readonly ok: boolean;
  readonly url: string;
  readonly limits: Limits;
  readonly slice?: Slice | undefined;
  readonly measuredPages: number;
  readonly notMeasuredPages: number;
  readonly totalFound: number;
  readonly totalPressed: number;
  readonly totalOmitted: number;
  readonly totalFaults: number;
  readonly durationMs: number;
  readonly pages: readonly PagePressReport[];
  readonly faults: readonly PressFault[];
}

/** Minimal browser-tab interface needed by the crawler (implemented by `PressPage` and testable fakes). */
export type Visitor = Pick<PressPage, 'go' | 'press' | 'shot' | 'found'>;

export interface PressAllOptions {
  /** Press each different control once in the whole run, not once on every page that shows it. */
  readonly once?: boolean | undefined;
  readonly url: string;
  readonly pages?: readonly (string | PageTarget)[] | undefined;
  readonly viewports?: readonly PressViewport[] | undefined;
  readonly limits?: Partial<Limits> | undefined;
  readonly slice?: Slice | undefined;
  readonly time?: Partial<TimeLimits> | undefined;
  /** One line as each page and control is started. */
  readonly onProgress?: ((line: string) => void) | undefined;
  readonly blockPolicy?: PressBlockPolicy | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly fixedNowMs?: number | undefined;
  readonly seed?: number | undefined;
  readonly notMeasuredPages?: readonly NotMeasuredPage[] | undefined;
  readonly onSeen?: ((seen: SeenStep) => void) | undefined;
  readonly openBrowser?: (() => Promise<Browser>) | undefined;
  readonly openVisitor?: ((origin: string, screen: Screen) => Promise<Visitor & { close(): Promise<void> }>) | undefined;
}

const CLOSE_BUTTON_RE = /^(?:close|dismiss|cancel|done|ok|got it|×|✕|✖|x)$/i;
const SIGN_IN_PATH_RE = /^\/(?:login|sign-?in)(?:\/|[?#]|$)/i;
/** Filling every field at once is its own press: controls that stay disabled until a form is complete appear only after it. */
const FILL_FOUND: Found = { ...FILL, group: 'fill', x: 0, y: 0, front: true, field: false, inDialog: false, selected: false };
const withFill = (controls: readonly Found[], path: readonly Target[]): readonly Found[] =>
  controls.some((f) => f.field) && !path.some((p) => p.kind === FILL.kind) ? [...controls, FILL_FOUND] : controls;

/** Split a slice into `into` sub-slices so multiple workers can share a long page evenly. */
export const cut = ({ at, of }: Slice, into: number): Slice[] =>
  Array.from({ length: into }, (_, i) => ({ at: at + of * i, of: of * into }));

const sameTarget = (a: Target, b: Target): boolean => a.kind === b.kind && a.name === b.name && a.nth === b.nth;
const toTarget = (f: Target): Target => ({ kind: f.kind, name: f.name, nth: f.nth });
/** The screen an address shows: a `#/…` route is a screen of its own; a query or an in-page anchor is not. */
const screenOf = (url: string): string => url.replace(/\?[^#]*/g, '').replace(/#(?!\/).*$/, '');

/** Human-readable replay path, e.g. `home > button "Settings" > button "Reset" #2`. */
export const stepName = (s: Step): string =>
  [
    s.page.name,
    ...s.presses.map((p) => `${p.kind} "${p.name}"${p.nth === 0 ? '' : ` #${String(p.nth + 1)}`}`),
  ].join(' > ');

/** True when a non-login page silently redirected to a sign-in route. */
export const signedOut = (page: PageTarget, shot: Shot): boolean =>
  SIGN_IN_PATH_RE.test(shot.url) && !SIGN_IN_PATH_RE.test(page.path);

/** Replay a step from a clean page state. Returns false if any press in the path is no longer present. */
export async function walkTo(tab: Visitor, step: Step): Promise<boolean> {
  await tab.go(step.page.path);
  for (const p of step.presses) {
    if (!await tab.press(p)) return false;
  }
  return true;
}

/** Position+identity key of a control, used by `frameOf` to spot repeating shell navigation. */
export const spot = (f: Found): string => `${f.kind}|${f.name}|${String(f.x)}|${String(f.y)}`;

/** Controls appearing at identical coordinates across >= 60% of sampled pages (shared page chrome/sidebar). */
export function frameOf(looks: readonly (readonly Found[])[]): Set<string> {
  const count = (all: readonly Set<string>[]): Map<string, number> => {
    const out = new Map<string, number>();
    for (const look of all) {
      for (const k of look) out.set(k, (out.get(k) ?? 0) + 1);
    }
    return out;
  };
  const spots = looks.map((look) => new Set(look.map(spot)));
  const first = count(spots);
  const framed = spots.filter((s) => [...s].filter((k) => (first.get(k) ?? 0) >= 3).length >= 2);
  return new Set([...count(framed)].filter(([, n]) => n >= 3 && n >= framed.length * 0.6).map(([k]) => k));
}

/** Normalize page inputs into `{ name, path }` records. */
export function normalizePages(baseUrl: URL, pages?: readonly (string | PageTarget)[]): PageTarget[] {
  if (pages === undefined || pages.length === 0) {
    const defaultPath = `${baseUrl.pathname || '/'}${baseUrl.search}`;
    return [{ name: defaultPath === '/' ? 'home' : defaultPath.replace(/^\/+/, ''), path: defaultPath }];
  }
  return pages.map((entry) => {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      const path = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
      const name = path === '/' ? 'home' : path.replace(/^\/+/, '');
      return { name, path };
    }
    const path = entry.path.startsWith('/') ? entry.path : `/${entry.path}`;
    return { name: entry.name.trim() || (path === '/' ? 'home' : path.replace(/^\/+/, '')), path };
  });
}

function validateSlice(slice?: Slice): Slice | undefined {
  if (slice === undefined) return undefined;
  if (!Number.isInteger(slice.of) || slice.of < 1 || !Number.isInteger(slice.at) || slice.at < 0 || slice.at >= slice.of) {
    throw new Error(`press: invalid slice ${String(slice.at)}/${String(slice.of)} (expected 0 <= at < of)`);
  }
  return slice;
}

function resolveLimits(raw?: Partial<Limits>): Limits {
  const limits: Limits = {
    depth: raw?.depth ?? DEFAULT_LIMITS.depth,
    perPage: raw?.perPage ?? DEFAULT_LIMITS.perPage,
    perGroup: raw?.perGroup ?? DEFAULT_LIMITS.perGroup,
    opened: raw?.opened ?? DEFAULT_LIMITS.opened,
    twins: raw?.twins ?? DEFAULT_LIMITS.twins,
  };
  if (limits.depth < 1 || limits.perPage < 0 || limits.perGroup < 1 || limits.opened < 1 || limits.twins < 1) {
    throw new Error(`press: invalid limits ${JSON.stringify(limits)}`);
  }
  return limits;
}

function viewportLabel(vp: PressViewport): string {
  const dims = `${String(vp.width)}x${String(vp.height)}`;
  return vp.name !== undefined && vp.name !== '' ? `${vp.name} (${dims})` : dims;
}

function makeOmitted(page: PageTarget, basePath: readonly Target[], target: Target, reason: OmittedReason, detail: string): OmittedControl {
  const path = [...basePath, toTarget(target)];
  return { target: toTarget(target), path, step: stepName({ page, presses: path }), reason, detail };
}

function filterWorth(
  found: readonly Found[],
  limits: Limits,
  page: PageTarget,
  basePath: readonly Target[],
  omitted: OmittedControl[],
): Found[] {
  const groups = new Map<string, number>();
  const kept: Found[] = [];
  for (const f of found) {
    const groupCount = groups.get(f.group) ?? 0;
    if (f.nth >= limits.twins) {
      omitted.push(makeOmitted(page, basePath, f, 'limit:twins', `twin #${String(f.nth + 1)} exceeds twins limit ${String(limits.twins)}`));
      continue;
    }
    if (groupCount >= limits.perGroup) {
      omitted.push(makeOmitted(page, basePath, f, 'limit:perGroup', `group item #${String(groupCount + 1)} exceeds perGroup limit ${String(limits.perGroup)}`));
      continue;
    }
    groups.set(f.group, groupCount + 1);
    kept.push(f);
  }
  return kept;
}

function createWindowsTracker(): (by: string, opened: readonly Found[]) => boolean {
  const seen = new Set<string>();
  const built = new Map<string, number>();
  return (by, opened) => {
    const shape = `${by}|${[...new Set(opened.map((f) => f.group))].toSorted().join('|')}`;
    const exact = `${shape}|${opened.map((f) => f.name.replaceAll(/\d+/g, '0')).join('|')}`;
    const n = built.get(shape) ?? 0;
    if (seen.has(exact) || n >= 3) return false;
    seen.add(exact);
    built.set(shape, n + 1);
    return true;
  };
}

const isPngBytes = (bytes: Uint8Array): boolean =>
  bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;

function isBlankShot(shot: Shot): string | null {
  if (shot.dom.visibleTextLength === 0 && shot.dom.domInteractiveCount === 0) {
    return 'page body has 0 visible characters and 0 interactive controls';
  }
  if (isPngBytes(shot.png) && shot.dom.visibleTextLength === 0) {
    const share = dominantShare(decodePng(shot.png));
    if (share >= 0.995) {
      return `single-colour blank screenshot (${(share * 100).toFixed(2)}% uniform) with 0 visible text`;
    }
  }
  return null;
}

function sameControlSet(a: readonly Found[], b: readonly Found[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (left === undefined || right === undefined || !sameTarget(left, right)) return false;
  }
  return true;
}

function isNoopPress(
  target: Found,
  parentShot: Shot,
  shot: Shot,
  parentFound: readonly Found[],
  foundAfter: readonly Found[],
): boolean {
  if (target.kind === 'key' || target.kind === 'fill') return false;
  if (target.selected) return false;
  if (shot.uncaughtErrors.length > 0 || shot.consoleErrors.length > 0 || shot.failedRequests.length > 0) return false;
  if (shot.url !== parentShot.url) return false;
  if (shot.sha.words !== parentShot.sha.words) return false;
  if (shot.requests.length > 0) return false;
  if (shot.dom.dialog.open !== parentShot.dom.dialog.open || shot.dom.dialog.count !== parentShot.dom.dialog.count) return false;
  if (!sameControlSet(parentFound, foundAfter)) return false;
  if (shot.effect !== undefined) {
    return !shot.effect.mutated && !shot.effect.scrolled && !shot.effect.inputChanged && !shot.effect.historyChanged;
  }
  return shot.sha.picture === parentShot.sha.picture;
}

/** The screen is the one the page loaded with: same address, words, dialogs and controls, and nothing was asked of the server. */
function asLoaded(loaded: Shot, found: readonly Found[], shot: Shot, after: readonly Found[]): boolean {
  if (shot.requests.length > 0 || shot.url !== loaded.url || shot.sha.words !== loaded.sha.words) return false;
  if (shot.dom.dialog.count !== loaded.dom.dialog.count || shot.effect?.inputChanged === true) return false;
  return sameControlSet(found, after);
}

/** A press on a page not loaded again that looks wrong: it counts only when a freshly loaded page says so too. */
function doubtful(target: Found, loaded: Shot, shot: Shot, found: readonly Found[], after: readonly Found[]): boolean {
  if (shot.uncaughtErrors.length > 0 || shot.consoleErrors.length > 0 || shot.failedRequests.length > 0) return true;
  if (shot.dom.dialog.count > loaded.dom.dialog.count) return true;
  return isNoopPress(target, loaded, shot, found, after);
}

function collectStepFaults(
  page: PageTarget,
  vpLabel: string,
  presses: readonly Target[],
  shot: Shot,
  parentShot: Shot | null,
  faults: PressFault[],
): void {
  const step = stepName({ page, presses });
  const path = presses.map(toTarget);
  for (const err of shot.uncaughtErrors) {
    faults.push({ code: 'uncaught-error', page, viewport: vpLabel, path, step, detail: err });
  }
  for (const err of shot.consoleErrors) {
    faults.push({ code: 'console-error', page, viewport: vpLabel, path, step, detail: err });
  }
  for (const req of shot.failedRequests) {
    const why = req.status !== undefined ? `HTTP ${String(req.status)}` : (req.errorText ?? 'failed');
    faults.push({ code: 'failed-request', page, viewport: vpLabel, path, step, detail: `${req.method} ${req.url} (${why})` });
  }
  const blankWhy = isBlankShot(shot);
  if (blankWhy !== null && (parentShot === null || isBlankShot(parentShot) === null)) {
    faults.push({ code: 'blank-page', page, viewport: vpLabel, path, step, detail: blankWhy });
  }
  const priorCutoffs = new Set((parentShot?.dom.cutoff ?? []).map((c) => `${c.kind}|${c.detail}`));
  for (const cutIssue of shot.dom.cutoff) {
    const key = `${cutIssue.kind}|${cutIssue.detail}`;
    if (!priorCutoffs.has(key)) {
      faults.push({ code: 'cutoff', page, viewport: vpLabel, path, step, detail: `${cutIssue.kind}: ${cutIssue.detail}` });
    }
  }
}

async function checkPopupClosable(
  tab: Visitor,
  page: PageTarget,
  presses: readonly Target[],
  openDialogCount: number,
  foundInOpenState: readonly Found[],
  blockPolicy: PressBlockPolicy | undefined,
): Promise<boolean> {
  // 1. Try keyboard Escape first (already positioned at the open dialog state).
  await tab.press(ESCAPE);
  const afterEsc = await tab.shot();
  if (!afterEsc.dom.dialog.open || afterEsc.dom.dialog.count < openDialogCount) {
    return true;
  }

  // 2. Try any explicit close/dismiss/cancel button inside the dialog.
  const closeCandidates = foundInOpenState.filter(
    (f) => f.inDialog && !f.field && CLOSE_BUTTON_RE.test(f.name) && blockReason(f, blockPolicy) === null,
  );
  for (const candidate of closeCandidates) {
    if (!await walkTo(tab, { page, presses })) break;
    if (!await tab.press(toTarget(candidate))) continue;
    const afterBtn = await tab.shot();
    if (!afterBtn.dom.dialog.open || afterBtn.dom.dialog.count < openDialogCount) {
      return true;
    }
  }
  return false;
}

interface QueueEntry {
  readonly presses: readonly Found[];
  readonly parentShot: Shot;
  readonly parentFound: readonly Found[];
}

/** Crawl one page on one viewport, returning full coverage counts, named omissions, and replayable faults. */
export async function explorePage(
  tab: Visitor,
  page: PageTarget,
  vpLabel: string,
  limits: Limits,
  opts: {
    readonly slice?: Slice | undefined;
    readonly blockPolicy?: PressBlockPolicy | undefined;
    readonly onSeen?: ((seen: SeenStep) => void) | undefined;
    readonly onProgress?: ((line: string) => void) | undefined;
    readonly time?: Partial<TimeLimits> | undefined;
    /** When the whole run must be over, on the `performance.now()` clock. */
    readonly runEnd?: number | undefined;
    /** Called when a control gave no answer: this tab still has that press in it and must not be used again. */
    readonly onStuck?: (() => void) | undefined;
    /** Given: a control pressed already, here or on another page, is not pressed again. */
    readonly pressedBefore?: Set<string> | undefined;
  } = {},
): Promise<PagePressReport> {
  const started = performance.now();
  const faults: PressFault[] = [];
  const omitted: OmittedControl[] = [];
  const seenControls = new Set<string>();
  const different = new Map<string, { pressed: boolean; why?: OmittedReason }>(), keys = new Map<string, string>();
  // A menu or banner entry is the same control on every page; anything else is one of the screen it stands on.
  const registerFound = (controls: readonly Found[], url: string): void => {
    for (const c of controls) {
      seenControls.add(`${c.kind}|${c.name}|${String(c.nth)}|${c.group}`);
      const key = `${vpLabel} ${c.frame === true ? 'frame' : screenOf(url)} ${c.kind} ${c.name}`;
      keys.set(`${c.kind}|${c.name}`, key);
      if (!different.has(key)) different.set(key, { pressed: false });
    }
  };

  const time = { ...TIME_LIMITS, ...opts.time };
  const pageEnd = started + time.pageMs, runEnd = opts.runEnd ?? started + time.runMs;
  const overran = (path: readonly Target[], detail: string): PressFault => {
    const step = stepName({ page, presses: path });
    const at = path.length === 0 ? 'on opening it' : `control "${path.at(-1)?.name ?? ''}"`;
    return { code: 'time-limit', page, viewport: vpLabel, path, step, detail: `time limit at ${page.path}, ${at}: ${detail}` };
  };

  opts.onProgress?.(`${page.name} ${vpLabel}: opening`);
  let rootShot: Shot;
  let rootFound: readonly Found[];
  try {
    [rootShot, rootFound] = await within(time.controlMs, (async () => {
      await tab.go(page.path);
      return [await tab.shot(), await tab.found()] as const;
    })());
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    if (e instanceof Overran) opts.onStuck?.();
    const refused: PressFault = { code: 'navigation-error', page, viewport: vpLabel, path: [], step: page.name, detail };
    faults.push(e instanceof Overran ? overran([], detail) : refused);
    return {
      page,
      viewport: vpLabel,
      status: 'measured',
      foundCount: 0,
      domInteractiveCount: 0,
      pressedCount: 0,
      stepsRun: 0,
      omittedCount: 0,
      omitted,
      faults,
      durationMs: Math.round(performance.now() - started),
    };
  }

  registerFound(rootFound, rootShot.url);
  opts.onSeen?.({ page, presses: [], viewport: vpLabel, shot: rootShot });
  collectStepFaults(page, vpLabel, [], rootShot, null, faults);

  if (signedOut(page, rootShot)) {
    faults.push({
      code: 'signed-out',
      page,
      viewport: vpLabel,
      path: [],
      step: page.name,
      detail: `expected ${page.path} but landed on sign-in route ${rootShot.url}`,
    });
  }

  const homeUrl = rootShot.url;
  const safeRoot: Found[] = [];
  for (const f of withFill(rootFound, [])) {
    const blocked = blockReason(f, opts.blockPolicy);
    if (blocked !== null) {
      omitted.push(makeOmitted(page, [], f, 'skipped:blocked', blocked));
      continue;
    }
    safeRoot.push(f);
  }
  // The page's own controls first: under a small limit the menu every page shares would take all of it.
  const worthRoot = filterWorth(safeRoot.toSorted((a, b) => Number(a.frame === true) - Number(b.frame === true)), limits, page, [], omitted);
  const queue: QueueEntry[] = [];
  for (let i = 0; i < worthRoot.length; i++) {
    const f = worthRoot[i];
    if (f === undefined) continue;
    if (opts.slice !== undefined && i % opts.slice.of !== opts.slice.at) {
      omitted.push(makeOmitted(page, [], f, 'skipped:slice', `assigned to slice ${String(i % opts.slice.of)}/${String(opts.slice.of)}`));
      continue;
    }
    queue.push({ presses: [f], parentShot: rootShot, parentFound: rootFound });
  }

  const expandedStates = new Set<string>([`${rootShot.sha.picture}|${rootShot.sha.words}|${rootShot.url}`]);
  const windows = createWindowsTracker();
  let pressedCount = 0;
  let stepsRun = 1; // initial page load
  let standing = false; // the tab still shows the page as it loaded, so the next press needs no load of its own

  while (pressedCount < limits.perPage) {
    const next = queue.shift();
    if (next === undefined) break;
    if (performance.now() > Math.min(pageEnd, runEnd)) {
      const used = performance.now() > runEnd ? `whole run's ${String(time.runMs)}` : `page's ${String(time.pageMs)}`;
      faults.push(overran(next.presses.map(toTarget), `the ${used} ms were used up before this control; ${String(queue.length + 1)} left unpressed`));
      queue.unshift(next);
      break;
    }
    const targets = next.presses.map(toTarget);
    const lastTarget = next.presses.at(-1);
    const step = stepName({ page, presses: targets });
    const key = lastTarget === undefined ? undefined : keys.get(`${lastTarget.kind}|${lastTarget.name}`);
    if (lastTarget !== undefined && key !== undefined && opts.pressedBefore !== undefined) {
      if (opts.pressedBefore.has(key)) {
        omitted.push(makeOmitted(page, targets.slice(0, -1), lastTarget, 'seen:pressed-before', 'pressed once already in this run'));
        continue;
      }
      opts.pressedBefore.add(key);
    }
    let shot: Shot;
    let foundAfter: readonly Found[];
    opts.onProgress?.(`${page.name} ${vpLabel}: ${String(pressedCount + 1)} ${step}`);
    try {
      const only = standing && targets.length === 1 ? targets[0] : undefined;
      standing = false;
      const look = async () => [await tab.shot(), await tab.found()] as const;
      const afresh = async () => (await walkTo(tab, { page, presses: targets }) ? await look() : null);
      const seen = await within(time.controlMs, (async () => {
        if (only === undefined || lastTarget === undefined || !await tab.press(only)) return afresh();
        const [now, after] = await look();
        return doubtful(lastTarget, rootShot, now, rootFound, after) ? afresh() : [now, after] as const;
      })());
      if (seen === null) {
        const detail = 'press target was not found or could not be pressed; press was NOT MEASURED';
        if (lastTarget !== undefined) {
          omitted.push(makeOmitted(page, targets.slice(0, -1), lastTarget, 'not-measured', detail));
        }
        faults.push({ code: 'press-not-measured', page, viewport: vpLabel, path: targets, step, detail });
        continue;
      }
      [shot, foundAfter] = seen;
    } catch (e) {
      if (e instanceof Overran) {
        opts.onStuck?.();
        faults.push(overran(targets, e.message));
        break;
      }
      const detail = `no usable answer from press (${e instanceof Error ? e.message : String(e)}); press was NOT MEASURED`;
      if (lastTarget !== undefined) {
        omitted.push(makeOmitted(page, targets.slice(0, -1), lastTarget, 'not-measured', detail));
      }
      faults.push({ code: 'press-not-measured', page, viewport: vpLabel, path: targets, step, detail });
      continue;
    }

    pressedCount++;
    stepsRun++;
    const done = key === undefined ? undefined : different.get(key);
    if (done !== undefined) done.pressed = true;
    registerFound(foundAfter, shot.url);
    opts.onSeen?.({ page, presses: targets, viewport: vpLabel, shot });
    collectStepFaults(page, vpLabel, targets, shot, next.parentShot, faults);

    if (lastTarget !== undefined && isNoopPress(lastTarget, next.parentShot, shot, next.parentFound, foundAfter)) {
      faults.push({
        code: 'noop-press',
        page,
        viewport: vpLabel,
        path: targets,
        step: stepName({ page, presses: targets }),
        detail: `${lastTarget.kind} "${lastTarget.name}" had no visible, DOM, URL, or network effect`,
      });
    }

    const openedDialog = shot.dom.dialog.open
      && (!next.parentShot.dom.dialog.open || shot.dom.dialog.count > next.parentShot.dom.dialog.count);
    if (openedDialog) {
      const closable = await checkPopupClosable(tab, page, targets, shot.dom.dialog.count, foundAfter, opts.blockPolicy);
      if (!closable) {
        faults.push({
          code: 'unclosable-popup',
          page,
          viewport: vpLabel,
          path: targets,
          step: stepName({ page, presses: targets }),
          detail: `dialog "${shot.dom.dialog.label || 'popup'}" did not close on Escape or any dialog close button`,
        });
      }
    }

    // Only worth a look when the next control is one of the page as it loaded.
    if (queue[0]?.presses.length === 1) {
      standing = asLoaded(rootShot, rootFound, shot, foundAfter);
      // A menu or pop-up closes on Escape; what stays different after that needs a load.
      if (!standing && shot.requests.length === 0 && await tab.press(ESCAPE)) standing = asLoaded(rootShot, rootFound, await tab.shot(), await tab.found());
    }

    const stateKey = `${shot.sha.picture}|${shot.sha.words}|${shot.url}`;
    const stayedOnPage = screenOf(shot.url) === screenOf(homeUrl);
    if (!stayedOnPage || expandedStates.has(stateKey)) continue;
    expandedStates.add(stateKey);

    const newlyOpened = withFill(foundAfter.filter((f) => !next.parentFound.some((b) => sameTarget(b, f))), next.presses);
    if (newlyOpened.length === 0) continue;

    if (next.presses.length >= limits.depth) {
      for (const child of newlyOpened) {
        omitted.push(makeOmitted(page, targets, child, 'limit:depth', `at max depth ${String(limits.depth)}`));
      }
      continue;
    }

    if (!windows(lastTarget?.group ?? '', newlyOpened)) {
      for (const child of newlyOpened) {
        omitted.push(makeOmitted(page, targets, child, 'limit:window-repeat', 'identical menu/dialog already explored'));
      }
      continue;
    }

    const safeOpened: Found[] = [];
    for (const child of newlyOpened) {
      const blocked = blockReason(child, opts.blockPolicy);
      if (blocked !== null) {
        omitted.push(makeOmitted(page, targets, child, 'skipped:blocked', blocked));
        continue;
      }
      safeOpened.push(child);
    }

    const worthOpened = filterWorth(safeOpened, limits, page, targets, omitted);
    const keepOpened = worthOpened.slice(0, limits.opened);
    const cutOpened = worthOpened.slice(limits.opened);
    for (const child of cutOpened) {
      omitted.push(makeOmitted(page, targets, child, 'limit:opened', `exceeds opened limit ${String(limits.opened)}`));
    }
    for (const child of keepOpened) {
      queue.push({ presses: [...next.presses, child], parentShot: shot, parentFound: foundAfter });
    }
  }

  for (const left of queue) {
    const last = left.presses.at(-1);
    if (last !== undefined) {
      const late = faults.some((f) => f.code === 'time-limit');
      const [reason, detail] = late ? ['limit:time', 'out of time'] as const : ['limit:perPage', `exceeds perPage limit ${String(limits.perPage)}`] as const;
      omitted.push(makeOmitted(page, left.presses.slice(0, -1).map(toTarget), last, reason, detail));
    }
  }

  const foundCount = seenControls.size;
  const onlySliceOmitted = opts.slice !== undefined && opts.slice.of > 1
    && omitted.length > 0 && omitted.every((o) => o.reason === 'skipped:slice');
  const allDoneElsewhere = omitted.some((o) => o.reason === 'seen:pressed-before');
  if ((foundCount > 0 || rootShot.dom.domInteractiveCount > 0) && pressedCount === 0 && !onlySliceOmitted && !allDoneElsewhere) {
    faults.push({
      code: 'zero-pressed',
      page,
      viewport: vpLabel,
      path: [],
      step: page.name,
      detail: `0 controls pressed on ${page.path} despite ${String(Math.max(foundCount, rootShot.dom.domInteractiveCount))} interactive control(s) present`,
    });
  }

  for (const o of omitted) {
    const left = different.get(keys.get(`${o.target.kind}|${o.target.name}`) ?? '');
    if (left !== undefined) left.why ??= o.reason;
  }

  return {
    page,
    viewport: vpLabel,
    status: 'measured',
    foundCount,
    domInteractiveCount: rootShot.dom.domInteractiveCount,
    pressedCount,
    stepsRun,
    omittedCount: omitted.length,
    omitted,
    controls: [...different].map(([key, one]) => ({ key, ...one })),
    faults,
    durationMs: Math.round(performance.now() - started),
  };
}

/** Press every pressable control across pages & viewports on a single loopback build and report all faults & coverage. */
export async function pressAll(opts: PressAllOptions): Promise<PressReport> {
  const started = performance.now();
  const baseUrl = assertLoopbackOrigin(opts.url, opts.env);
  const limits = resolveLimits(opts.limits);
  const slice = validateSlice(opts.slice);
  const pages = normalizePages(baseUrl, opts.pages);
  const viewports = opts.viewports !== undefined && opts.viewports.length > 0 ? opts.viewports : DEFAULT_VIEWPORTS;

  const pageReports: PagePressReport[] = [];
  const pressedBefore = opts.once === true ? new Set<string>() : undefined;
  const runMs = opts.time?.runMs ?? TIME_LIMITS.runMs, runEnd = started + runMs;
  const late: { page: PageTarget; viewport: string }[] = [];
  let stuck = false;
  let browser: Browser | null = null;
  try {
    if (opts.openVisitor === undefined) {
      // No back/forward cache: a page kept there holds its live connection, six of them fill Chrome's limit for one server, and every later request waits.
      browser = await (opts.openBrowser ?? (() => openChrome(undefined, 30_000, ['--disable-gpu-compositing', '--num-raster-threads=1', '--disable-features=BackForwardCache'])))();
    }
    for (const vp of viewports) {
      const vpLabel = viewportLabel(vp);
      const screen: Screen = {
        width: vp.width,
        height: vp.height,
        mobile: vp.mobile === true,
      };
      const tab = opts.openVisitor !== undefined
        ? await opts.openVisitor(baseUrl.origin, screen)
        : await (async (): Promise<PressPage> => {
          if (browser === null) throw new Error('press: browser was not initialized');
          return PressPage.open(browser, baseUrl.origin, screen, {
            fixedNowMs: opts.fixedNowMs,
            seed: opts.seed,
            env: opts.env,
          });
        })();
      try {
        for (const page of pages) {
          if (stuck || performance.now() > runEnd) {
            late.push({ page, viewport: vpLabel });
            continue;
          }
          const report = await explorePage(tab, page, vpLabel, limits, {
            slice,
            time: opts.time,
            runEnd, pressedBefore,
            onProgress: opts.onProgress,
            onStuck: () => { stuck = true; },
            blockPolicy: opts.blockPolicy,
            onSeen: opts.onSeen,
          });
          pageReports.push(report);
        }
      } finally {
        await tab.close();
      }
    }
  } finally {
    if (browser !== null) await browser.close();
  }

  for (const skipped of opts.notMeasuredPages ?? []) {
    const path = skipped.page.startsWith('/') ? skipped.page : `/${skipped.page}`;
    pageReports.push({
      page: { name: skipped.page, path },
      viewport: 'none',
      status: 'not-measured',
      notMeasuredReason: skipped.reason,
      foundCount: 0,
      domInteractiveCount: 0,
      pressedCount: 0,
      stepsRun: 0,
      omittedCount: 0,
      omitted: [],
      faults: [],
      durationMs: 0,
    });
  }

  for (const { page, viewport } of late) {
    const why = stuck ? 'the run stopped at a control that gave no answer' : `the whole run's ${String(runMs)} ms were used up`;
    pageReports.push({
      page, viewport, status: 'not-measured', notMeasuredReason: why, foundCount: 0, domInteractiveCount: 0,
      pressedCount: 0, stepsRun: 0, omittedCount: 0, omitted: [], durationMs: 0,
      faults: [{ code: 'time-limit', page, viewport, path: [], step: page.name, detail: `time limit at ${page.path}: not opened, ${why}` }] });
  }

  const allFaults = pageReports.flatMap((p) => p.faults);
  const measuredPages = pageReports.filter((p) => p.status === 'measured').length;
  const notMeasuredPages = pageReports.filter((p) => p.status === 'not-measured').length;
  const totalFound = pageReports.reduce((sum, p) => sum + p.foundCount, 0);
  const totalPressed = pageReports.reduce((sum, p) => sum + p.pressedCount, 0);
  const totalOmitted = pageReports.reduce((sum, p) => sum + p.omittedCount, 0);

  return {
    ok: allFaults.length === 0 && measuredPages > 0,
    url: baseUrl.toString(),
    limits,
    ...(slice === undefined ? {} : { slice }),
    measuredPages,
    notMeasuredPages,
    totalFound,
    totalPressed,
    totalOmitted,
    totalFaults: allFaults.length,
    durationMs: Math.round(performance.now() - started),
    pages: pageReports,
    faults: allFaults,
  };
}

/** Concise human-readable summary of a `PressReport`. */
export function formatPressReport(report: PressReport): string {
  const head = `${report.ok ? 'PASS' : 'FAIL'} press (${report.url}): `
    + `${String(report.measuredPages)} measured, ${String(report.notMeasuredPages)} not-measured, `
    + `${String(report.totalPressed)}/${String(report.totalFound)} pressed, `
    + `${String(report.totalOmitted)} omitted, ${String(report.totalFaults)} fault(s) in ${String(report.durationMs)} ms`;
  const pageLines = report.pages.map((p) => {
    if (p.status === 'not-measured') {
      return `  [NOT MEASURED] ${p.page.name}: ${p.notMeasuredReason ?? 'skipped'}`;
    }
    return `  [${p.faults.length === 0 ? 'OK' : 'FAIL'}] ${p.page.name} @ ${p.viewport}: `
      + `pressed ${String(p.pressedCount)}/${String(p.foundCount)}, omitted ${String(p.omittedCount)}, `
      + `faults ${String(p.faults.length)} (${String(p.durationMs)} ms)`;
  });
  const faultLines = report.faults.map((f) => `  FAULT [${f.code}] (${f.viewport}) ${f.step}: ${f.detail}`);
  return `${[head, ...pageLines, ...faultLines].join('\n')}\n`;
}
