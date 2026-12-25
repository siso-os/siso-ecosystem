#!/usr/bin/env node
// Real-Chrome matrix crucible (`npm run crucible:examples`). Builds every example screen plus a 4-DNA showcase
// (record-table + ledger-money-view under each preset) into .out/crucible-pages/, then opens EVERY page in
// headless Google Chrome at 390x844, 768x1024 and 1440x900 across light and dark themes, each in a fresh browser
// context served from loopback, and judges it with packages/crucible: broken images, console/page errors,
// horizontal overflow, clipped controls, missing AX names (Chrome's own accessibility tree), text contrast,
// real Tab traversal, paint timing. PNGs + the sealed crucible-receipt.json land in .out/crucible-showcase/.
// Before trusting a pass it runs the controls: the planted-defect page must FAIL on every axis and the clean
// page must PASS, or the run aborts (a blind crucible proves nothing).
// Exit 0 = 100% pass, 1 = any failure, 2 = launch/control error. $SISO_CRUCIBLE_KEY -> HMAC seal; $CHROME_PATH.
// Optional flags: --theme light|dark|both  --themes light,dark  --viewports 390,768,1440  --require-hmac
// Verify mode: node bin/run-crucible.ts --verify <crucible-receipt.json> [--require-hmac]  (exit 0 valid, 1 invalid).
// Without $SISO_CRUCIBLE_KEY the seal is plain sha256: tamper-evident, not authentic. --require-hmac refuses it.
import { createServer } from "node:http";
import type { Server } from "node:http";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { parseJson } from "../packages/contract/index.ts";
import { compileApp } from "../packages/compiler/index.ts";
import { PRESET_IDS } from "../packages/dna/index.ts";
import { isRecord, sha256Hex } from "../packages/shared/index.ts";
import { auditLayout, buildReceipt, cap, horizontalOverflow, isTheme, judge, layoutExpression, measureExpression, missingAxLabels, pageStem, readLayout,
  readMeasure, readSalient, THEMES, verifyReceipt, verifySaliency, VIEWPORTS } from "../packages/crucible/index.ts";
import type { CrucibleReceipt, JudgedRun, PageMetrics, PageRun, Theme, Viewport } from "../packages/crucible/index.ts";
import { launchChrome } from "./cdp.ts";
import type { Browser, CdpEvent } from "./cdp.ts";
import { EXAMPLE_APPS, loadExample } from "./build-examples.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PAGES = join(ROOT, ".out", "crucible-pages");
const SHOWCASE = join(ROOT, ".out", "crucible-showcase");
const CONTROLS = join(ROOT, "packages", "crucible", "fixtures");
const SHOWCASE_SCREENS = ["engagements", "ledger"] as const;

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".webp": "image/webp", ".woff2": "font/woff2", ".ico": "image/x-icon",
};

/** Static loopback server rooted at `dir`; refuses anything that resolves outside it. */
export async function serveDir(dir: string): Promise<{ origin: string; close: () => Promise<void> }> {
  const root = resolve(dir);
  const handle = async (req: Parameters<NonNullable<Parameters<typeof createServer>[0]>>[0],
    res: Parameters<NonNullable<Parameters<typeof createServer>[0]>>[1]): Promise<void> => {
    let path: string;
    try {
      path = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const file = resolve(root, `.${path}`);
    if (file !== root && !file.startsWith(root + sep)) { res.writeHead(403).end(); return; }
    if (path === "/favicon.ico") { res.writeHead(204).end(); return; }
    let body: Buffer;
    try {
      body = await readFile(file);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-store" }).end(body);
  };
  const server: Server = createServer((req, res) => {
    void handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(500).end(); });
  });
  await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("SERVER_NO_PORT");
  return { origin:
    `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }) };
}

export async function listHtml(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries.toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (/\.html?$/i.test(entry.name)) out.push(relative(dir, full).split(sep).join("/"));
    }
  };
  await walk(dir);
  return out;
}

const at = (value: unknown, ...path: string[]): unknown => {
  let cur = value;
  for (const key of path) cur = isRecord(cur) ? cur[key] : undefined;
  return cur;
};
const str = (value: unknown): string => (typeof value === "string" ? value : value === undefined || value === null ? "" : JSON.stringify(value));
const pause = (ms: number) => new Promise((done) => { setTimeout(done, ms); });

/** One page at one viewport and theme in a fresh, isolated browser context. */
export async function runPage(browser: Browser, origin: string, page: string, viewport: Viewport, outDir: string,
  theme: Theme = "light"): Promise<PageRun> {
  const { cdp } = browser;
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  let loadError: string | null = null;
  const { browserContextId } = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true });
  const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  const send = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) => cdp.send<T>(method, params, sessionId);
  const off = cdp.on((event: CdpEvent) => {
    if (event.sessionId !== sessionId) return;
    const p = event.params;
    if (event.method === "Runtime.consoleAPICalled" && (p["type"] === "error" || p["type"] === "assert")) {
      const args = Array.isArray(p["args"]) ? p["args"] : [];
      consoleErrors.push(args.map((arg: unknown) => str(at(arg, "value") ?? at(arg, "description"))).join(" "));
    }
    if (event.method === "Log.entryAdded" && at(p, "entry", "level") === "error") consoleErrors.push(`${str(at(p, "entry", "source"))}: ${str(at(p, "entry",
      "text"))}`);
    if (event.method === "Runtime.exceptionThrown") pageErrors.push(str(at(p, "exceptionDetails", "exception", "description") ?? at(p, "exceptionDetails",
      "text")));
  });
  const evaluate = async (expression: string): Promise<unknown> => {
    const answer = await send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>("Runtime.evaluate", { expression, returnByValue: true,
      awaitPromise: true });
    if (answer.exceptionDetails) throw new Error(`EVAL: ${answer.exceptionDetails.text ?? "exception"}`);
    return answer.result?.value;
  };

  const metrics: PageMetrics = { brokenImages: 0, consoleErrors: 0, pageErrors: 0, horizontalOverflowPx: 0, clippedInteractiveCount: 0,
    ariaMissingLabels: 0, contrastFailures: 0, interactiveCount: 0, keyboardReachableCount: 0, renderMs: null };
  const craft: Partial<PageRun["evidence"]> = {};
  let brokenImages: string[] = [];
  let clipped: string[] = [];
  let contrast: string[] = [];
  let ariaMissing: string[] = [];
  let screenshot: PageRun["screenshot"] = null;
  try {
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Log.enable");
    await send("Accessibility.enable");
    await send("Emulation.setDeviceMetricsOverride", { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile });
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    const loaded = cdp.waitFor("Page.loadEventFired", sessionId, 15_000);
    const nav = await send<{ errorText?: string }>("Page.navigate", { url: `${origin}/${page.split("/").map(encodeURIComponent).join("/")}` });
    if (nav.errorText) throw new Error(`navigate: ${nav.errorText}`);
    await loaded;
    // Settle: fonts, two frames, and a beat for late timers that log errors.
    await evaluate(
      "Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1000))]).then(() => new Promise((r) => requestAnimationFrame(() => " +
        "requestAnimationFrame(() => r(true)))))");
    await pause(150);

    const measure = readMeasure(await evaluate(measureExpression(viewport.width)));
    metrics.horizontalOverflowPx = Math.max(0, Math.round(horizontalOverflow(measure)));
    metrics.interactiveCount = measure.interactiveCount;
    metrics.brokenImages = measure.brokenImages;
    for (const key of ["verticalRails", "inkRatio", "quadrantBalance", "apcaFailures", "tabularFailures",
      "copyFailures"] as const) metrics[key] = measure[key];
    for (const key of ["apca", "tabular", "copy"] as const) craft[key] = cap(measure[key]);
    brokenImages = measure.brokenImageItems;
    clipped = measure.clipped;
    contrast = measure.contrast;
    metrics.renderMs = measure.fcp ?? measure.load;

    const probe = await evaluate(layoutExpression(viewport.width));
    const layout = readLayout(probe);
    const uicrit = auditLayout(layout).map((f) => `${f.rule} ${f.id}: ${f.message}`);
    const saliency = verifySaliency(readSalient(isRecord(probe) ? probe["salient"] : undefined), layout.width, layout.height).failures;
    metrics.uicritFailures = uicrit.length;
    metrics.saliencyFailures = saliency.length;
    craft.uicrit = cap(uicrit);
    craft.saliency = cap(saliency);

    ariaMissing = missingAxLabels(await send("Accessibility.getFullAXTree"));

    const shot = await send<{ data: string }>("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false });
    const png = Buffer.from(shot.data, "base64");
    const file = join(outDir, `${pageStem(page)}-${viewport.name}-${theme}.png`);
    await writeFile(file, png);
    screenshot = { file: relative(ROOT, file).split(sep).join("/"), sha256: sha256Hex(png), bytes: png.length };

    // Real keyboard traversal: Tab from the top of the document, record every distinct control reached.
    await evaluate(
      "(() => { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); window.focus(); return true; })()");
    const reached = new Set<string>();
    const presses = Math.min(measure.interactiveCount + 1, 50);
    for (let i = 0; i < presses; i += 1) {
      const base = { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 };
      await send("Input.dispatchKeyEvent", { ...base, type: "rawKeyDown" });
      await send("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
      const id = await evaluate("document.activeElement ? document.activeElement.getAttribute('data-crucible-i') : null");
      if (typeof id === "string") reached.add(id);
    }
    metrics.keyboardReachableCount = reached.size;
  } catch (error) {
    loadError = error instanceof Error ? error.message : String(error);
  } finally {
    off();
    await cdp.send("Target.closeTarget", { targetId }).catch((error: unknown) => { process.stderr.write(`crucible: closeTarget: ${String(error)}\n`); });
    await cdp.send("Target.disposeBrowserContext", { browserContextId }).catch((error: unknown) => {
      process.stderr.write(`crucible: disposeBrowserContext: ${String(error)}\n`); });
  }
  metrics.brokenImages = brokenImages.length;
  metrics.consoleErrors = consoleErrors.length;
  metrics.pageErrors = pageErrors.length;
  metrics.clippedInteractiveCount = clipped.length;
  metrics.ariaMissingLabels = ariaMissing.length;
  metrics.contrastFailures = contrast.length;
  if (metrics.renderMs !== null) metrics.renderMs = Math.round(metrics.renderMs * 10) / 10;
  return {
    page, viewport: viewport.name, theme, metrics, screenshot,
    evidence: { ...craft, brokenImages: cap(brokenImages), consoleErrors: cap(consoleErrors), pageErrors: cap(pageErrors), clipped: cap(clipped),
      ariaMissing: cap(ariaMissing), contrast: cap(contrast), loadError },
  };
}

export type CrucibleOptions = { chromePath?: string; key?: string; viewports?: readonly Viewport[]; themes?: readonly Theme[] };
export type CrucibleOutcome = { receipt: CrucibleReceipt; receiptPath: string; runs: JudgedRun[] };

export async function runCrucible(htmlDir: string, outDir: string, options: CrucibleOptions = {}): Promise<CrucibleOutcome> {
  const pages = await listHtml(htmlDir);
  return runPages(htmlDir, pages, outDir, options);
}

export async function runPages(htmlDir: string, pages: readonly string[], outDir: string, options: CrucibleOptions = {}): Promise<CrucibleOutcome> {
  if (pages.length === 0) throw new Error(`NO_HTML: ${htmlDir}`);
  const viewports = options.viewports ?? VIEWPORTS;
  const themes = options.themes ?? THEMES;
  if (viewports.length === 0) throw new Error("NO_VIEWPORTS");
  if (themes.length === 0) throw new Error("NO_THEMES");
  await mkdir(outDir, { recursive: true });
  const server = await serveDir(htmlDir);
  let browser: Browser | null = null;
  try {
    browser = await launchChrome(options.chromePath ? { chromePath: options.chromePath } : {});
    const runs: JudgedRun[] = [];
    for (const page of pages) {
      for (const viewport of viewports) {
        for (const theme of themes) runs.push(judge(await runPage(browser, server.origin, page, viewport, outDir, theme)));
      }
    }
    const receipt = buildReceipt(runs, browser.version, new Date().toISOString(), options.key, { viewports, themes });
    const receiptPath = join(outDir, "crucible-receipt.json");
    await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    return { receipt, receiptPath, runs: receipt.runs };
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
}

/** Compiles every example screen and the 4-DNA showcase into `dir`; returns the page paths (relative). */
export async function buildCruciblePages(dir: string): Promise<string[]> {
  await rm(dir, { recursive: true, force: true });
  const pages: string[] = [];
  const emit = async (sub: string, files: Readonly<Record<string, string>>): Promise<void> => {
    await mkdir(join(dir, sub), { recursive: true });
    for (const [name, text] of Object.entries(files)) {
      if (!name.endsWith(".html") || name === "index.html") continue;
      await writeFile(join(dir, sub, name), text);
      pages.push(`${sub}/${name}`);
    }
  };
  for (const app of EXAMPLE_APPS) await emit(app, loadExample(app).files);
  const src = join(ROOT, "examples", "agency-ops");
  const read = (p: string): unknown => parseJson(readFileSync(join(src, p), "utf8"), p);
  for (const dna of PRESET_IDS) {
    const app = compileApp({ edg: read("edg.json"), brand: { preset: dna }, data: read("data.json"),
      title: `${dna} showcase`, screens: SHOWCASE_SCREENS.map((s) => read(`screens/${s}.spec.json`)) });
    await emit(`showcase-${dna}`, app.files);
  }
  return pages.toSorted();
}

/** The controls: planted defects must fail on every axis, the clean page must pass. Returns problems. */
export function checkControls(runs: readonly JudgedRun[]): string[] {
  const problems: string[] = [];
  for (const r of runs) {
    const label = `@${r.viewport}${r.theme ? `/${r.theme}` : ""}`;
    if (r.page === "clean.html" && !r.pass) problems.push(`clean.html ${label} should pass: ${r.failures.join("; ")}`);
    if (r.page !== "broken.html") continue;
    const m = r.metrics;
    const want: Array<[string, boolean]> = [
      ["brokenImages", (m.brokenImages ?? 0) > 0],
      ["consoleErrors", m.consoleErrors > 0],
      ["pageErrors", m.pageErrors > 0],
      ["ariaMissingLabels", m.ariaMissingLabels > 0],
      ["contrastFailures", m.contrastFailures > 0],
      ["clippedInteractiveCount", m.clippedInteractiveCount > 0],
    ];
    if (r.viewport === "390" || r.viewport === "768") want.push(["horizontalOverflowPx", m.horizontalOverflowPx > 0]);
    want.push(["control inside a visually-hidden container", r.evidence.clipped.some((c) => c.includes("inside visually-hidden"))]);
    want.push(["control clipped by an overflow ancestor", r.evidence.clipped.some((c) => c.includes("clipped by"))]);
    for (const [axis, caught] of want) if (!caught) problems.push(`broken.html ${label}: crucible missed the planted ${axis}`);
  }
  return problems;
}

export function parseCrucibleArgs(args: readonly string[]): Pick<CrucibleOptions, "viewports" | "themes"> {
  const out: { viewports?: readonly Viewport[]; themes?: readonly Theme[] } = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--theme" || arg === "--themes") {
      const val = args[i + 1];
      if (!val) throw new Error(`USAGE: ${arg} requires light|dark|both or comma-separated themes`);
      i += 1;
      if (val === "both" || val === "all") { out.themes = THEMES; continue; }
      const parts = val.split(",").map((s) => s.trim()).filter(Boolean);
      const parsed: Theme[] = [];
      for (const p of parts) {
        if (!isTheme(p)) throw new Error(`USAGE: invalid theme "${p}" (expected light or dark)`);
        if (!parsed.includes(p)) parsed.push(p);
      }
      if (parsed.length === 0) throw new Error(`USAGE: ${arg} requires at least one theme`);
      out.themes = parsed;
    } else if (arg === "--viewports") {
      const val = args[i + 1];
      if (!val) throw new Error("USAGE: --viewports requires comma-separated widths (e.g. 390,768,1440)");
      i += 1;
      const parts = val.split(",").map((s) => s.trim()).filter(Boolean);
      const parsed: Viewport[] = [];
      for (const p of parts) {
        const match = VIEWPORTS.find((v) => v.name === p || `${v.width}x${v.height}` === p);
        if (!match) throw new Error(`USAGE: unknown viewport "${p}" (expected ${VIEWPORTS.map((v) => v.name).join(", ")})`);
        if (!parsed.includes(match)) parsed.push(match);
      }
      if (parsed.length === 0) throw new Error("USAGE: --viewports requires at least one viewport");
      out.viewports = parsed;
    } else {
      throw new Error(`USAGE: unknown argument "${arg}"`);
    }
  }
  return out;
}

const row = (r: JudgedRun): string => {
  const m = r.metrics;
  const tag = `${r.viewport}/${r.theme ?? "light"}`;
  return `${r.pass ? "PASS" : "FAIL"}  ${r.page.padEnd(40)} @${tag.padEnd(10)} overflow=${m.horizontalOverflowPx}px brokenImg=${
    m.brokenImages ?? 0} console=${m.consoleErrors} page=${m.pageErrors} clipped=${m.clippedInteractiveCount} aria=${m.ariaMissingLabels} contrast=${
      m.contrastFailures} uicrit~${m.uicritFailures ?? 0} saliency~${m.saliencyFailures ?? 0} tab=${m.keyboardReachableCount}/${
        m.interactiveCount} render=${m.renderMs ?? "?"}ms png=${r.screenshot?.file ?? "-"}`;
};

export type ReceiptCheck = { ok: boolean; alg: string; reason: string };

/** Fail-closed receipt check: the seal must verify, and with requireHmac an unkeyed sha256 seal is refused. */
export function checkReceipt(receipt: unknown, key: string | undefined, requireHmac: boolean): ReceiptCheck {
  const seal = isRecord(receipt) ? receipt["seal"] : undefined;
  const alg = isRecord(seal) && typeof seal["alg"] === "string" ? seal["alg"] : "none";
  if (requireHmac && alg !== "hmac-sha256") return { ok: false, alg, reason: "seal is not hmac-sha256 (--require-hmac)" };
  if (alg === "hmac-sha256" && (key === undefined || key === "")) return { ok: false, alg, reason: "hmac seal needs $SISO_CRUCIBLE_KEY" };
  if (!verifyReceipt(receipt, key === "" ? undefined : key)) return { ok: false, alg, reason: "seal does not verify" };
  return { ok: true, alg, reason: alg === "hmac-sha256" ? "keyed seal verifies" : "unkeyed sha256 seal verifies (tamper-evident, not authentic)" };
}

async function main(argv: readonly string[] = []): Promise<number> {
  const key = process.env["SISO_CRUCIBLE_KEY"];
  const requireHmac = argv.includes("--require-hmac");
  const args = argv.filter((a) => a !== "--require-hmac");
  if (args[0] === "--verify") {
    const file = args[1];
    if (file === undefined || args.length !== 2) throw new Error("USAGE: --verify <crucible-receipt.json> [--require-hmac]");
    const check = checkReceipt(parseJson(await readFile(file, "utf8"), file), key, requireHmac);
    process.stdout.write(`crucible verify: ${check.ok ? "OK" : "FAIL"} ${check.alg}: ${check.reason}\n`);
    return check.ok ? 0 : 1;
  }
  if (requireHmac && (key === undefined || key === "")) {
    process.stderr.write("run-crucible: --require-hmac needs $SISO_CRUCIBLE_KEY\n");
    return 2;
  }
  const cli = parseCrucibleArgs(args);
  const opts: CrucibleOptions = { ...(key !== undefined && key !== "" ? { key } : {}), ...cli };
  const activeViewports = opts.viewports ?? VIEWPORTS;
  const activeThemes = opts.themes ?? THEMES;
  await rm(SHOWCASE, { recursive: true, force: true });
  const controls = await runPages(CONTROLS, ["broken.html", "clean.html"], join(SHOWCASE, "controls"), opts);
  const problems = checkControls(controls.runs);
  const brokenTotal = controls.runs.filter((r) => r.page === "broken.html").length;
  const cleanTotal = controls.runs.filter((r) => r.page === "clean.html").length;
  process.stdout.write(`controls: ${controls.runs.filter((r) => r.page === "broken.html" && !r.pass).length}/${
    brokenTotal} planted-defect runs failed as required, ${controls.runs.filter((r) => r.page === "clean.html" && r.pass).length}/${
      cleanTotal} clean runs passed\n`);
  if (problems.length > 0) { for (const p of problems) process.stdout.write(`  CONTROL ${p}\n`); return 2; }
  const pages = await buildCruciblePages(PAGES);
  const { receipt, receiptPath } = await runPages(PAGES, pages, SHOWCASE, opts);
  process.stdout.write(`crucible: ${receipt.browser}; ${pages.length} pages x ${activeViewports.map((v) => `${v.width}x${
    v.height}`).join(" + ")} x ${activeThemes.join("+")}\n`);
  for (const r of receipt.runs) {
    process.stdout.write(`${row(r)}\n`);
    for (const f of r.failures) process.stdout.write(`        - ${f}\n`);
  }
  process.stdout.write(`crucible: ${receipt.summary.passed}/${receipt.summary.runs} passed; receipt ${relative(ROOT, receiptPath)} seal ${
    receipt.seal.alg}:${receipt.seal.digest.slice(0, 16)}\n`);
  return receipt.pass ? 0 : 1;
}

if (import.meta.main === true) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`run-crucible: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
