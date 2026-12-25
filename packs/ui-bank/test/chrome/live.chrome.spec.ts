// A live preview has to answer the way the organs' own cores do. The same moves go to the page in real Chrome and to the core,
// and the two are compared: rows in order, every figure to the cent, who may be undone.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchChrome, type Browser } from "../../bin/cdp.ts";
import { serveDir } from "../../bin/run-crucible.ts";
import { loadExample } from "../../bin/build-examples.ts";
import { formatMinor, formatPeriod, parseCurrency, parseJson, toMinor } from "../../packages/contract/index.ts";
import { organInput, parseDataset, parseEdg, validateScreen } from "../../packages/compiler/index.ts";
import { columnTotals, createLedger, createTable, ledgerBinding, reduceLedger, reduceTable, rollup, tabField, totals, visibleEntries, visibleRows,
  type OrganInput, type Period } from "../../packages/organs/index.ts";

let dir = "", browser: Browser, served: { origin: string; close: () => Promise<void> };
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "live-"));
  for (const app of ["agency-ops", "atelier-os", "clinic-portal"]) for (const [name, text] of Object.entries(loadExample(app,
    true).files)) if (name.endsWith(".html")) await writeFile(join(dir, name), text);
  served = await serveDir(dir);
  browser = await launchChrome();
});
after(async () => { await browser.close(); await served.close(); await rm(dir, { recursive: true, force: true }); });

type Run = <T>(code: string) => Promise<T>;
async function open(page: string): Promise<{ run: Run; errors: string[] }> {
  const { cdp } = browser, errors: string[] = [];
  const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  cdp.on((e) => { if (e.sessionId === sessionId && e.method === "Runtime.exceptionThrown") errors.push(JSON.stringify(e.params)); });
  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send("Runtime.enable", {}, sessionId);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
  const loaded = cdp.waitFor("Page.loadEventFired", sessionId);
  await cdp.send("Page.navigate", { url: `${served.origin}/${page}` }, sessionId);
  await loaded;
  const run: Run = async <T>(code: string) => {
    const r = await cdp.send<{ result: { value: T }; exceptionDetails?: unknown }>("Runtime.evaluate", { returnByValue: true,
      expression: `(() => { const $ = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)], shown = (s) => all(s).filter((x) ` +
        `=> x.offsetParent); ${code} })()` }, sessionId);
    assert.equal(r.exceptionDetails, undefined, code);
    return r.result.value;
  };
  return { run, errors };
}

/** what the core is given for one example screen */
async function input(app: string, id: string): Promise<OrganInput> {
  const at = join("examples", app), json = async (f: string): Promise<unknown> => parseJson(await readFile(join(at, f), "utf8"), f);
  const edg = parseEdg(await json("edg.json"));
  return organInput(validateScreen(await json(`screens/${id}.spec.json`), edg), parseDataset(await json("data.json"), edg), new Set(edg.capabilities));
}

test("the ledger's filters and periods give the core's figures", { timeout: 60_000 }, async () => {
  const { run, errors } = await open("ledger.html"), given = await input("agency-ops", "ledger");
  let core = createLedger(ledgerBinding(given), given.rows);
  const cur = parseCurrency(core.bind.amount.currency);
  const same = async (step: string): Promise<void> => {
    const page = await run<{ rows: string[]; sums: string[]; count: string;
      roll: string[][] }>(
        `return { rows: shown("[data-entries] tbody tr").map((r) => r.dataset.rowId), sums: ["inflow", "outflow", "net"].map((k) => $("[data-total=" + k ` +
          `+ "]").textContent), count: $("[data-total=count]").textContent, roll: all("[data-rollup] tbody tr").map((r) => [...r.cells].map((c) => ` +
            `c.textContent)) }`);
    const t = totals(core);
    assert.deepEqual(page, {
      rows: visibleEntries(core).map((r) => r.id), sums: [t.inflow, t.outflow, t.net].map((m) => formatMinor(m, cur)), count: String(t.count),
      roll: rollup(core).map((r) => [formatPeriod(r.period), formatMinor(r.inflow, cur), formatMinor(r.outflow, cur), formatMinor(r.net, cur),
        String(r.count)]),
    }, step);
  };
  await same("as it opens");
  for (const status of core.bind.status.values) {
    await run(`$('[data-status-pill="${status}"]').click()`);
    core = reduceLedger(core, { type: "toggle-status", status });
    await same(`and ${status}`);
  }
  await run(`$("[data-status-clear]").click()`);
  core = reduceLedger(core, { type: "clear-status" });
  for (const period of ["day", "year", "month"] satisfies Period[]) {
    await run(`$('[data-period="${period}"]').click()`);
    core = reduceLedger(core, { type: "period", period });
    await same(`by ${period}`);
  }
  assert.deepEqual(errors, []);
});

test("the table sorts, searches and filters as the core does", { timeout: 60_000 }, async () => {
  const { run, errors } = await open("commissions.html"), given = await input("atelier-os", "commissions");
  let core = createTable(given.columns, given.rows, given.editable);
  const same = async (step: string): Promise<void> => assert.deepEqual(await run<string[]>(`return shown("tbody tr").map((r) => r.dataset.rowId)`),
    visibleRows(core).map((r) => r.id), step);
  await same("as it opens");
  for (const f of given.columns) for (const turn of ["up", "down", "off"]) {
    await run(`$('[data-sort="${f.key}"]').click()`);
    core = reduceTable(core, { type: "sort", key: f.key, additive: false });
    await same(`${f.key} ${turn}`);
  }
  for (const f of given.columns.filter((c) => c.kind === "enum")) for (const value of [...f.values, ""]) {
    await run(`const s = $('[data-filter="${f.key}"]'); s.value = "${value}"; s.dispatchEvent(new Event("input", { bubbles: true }))`);
    core = reduceTable(core, { type: "filter", key: f.key, values: value === "" ? [] : [value] });
    await same(`${f.key} is ${value}`);
  }
  for (const text of ["ring", "zzz", ""]) {
    await run(`const s = $("[data-search]"); s.value = "${text}"; s.dispatchEvent(new Event("input", { bubbles: true }))`);
    core = reduceTable(core, { type: "search", query: text });
    await same(`search ${text}`);
  }
  assert.deepEqual(errors, []);
});

test("the status tabs filter the rows, and the foot adds up what is left", { timeout: 60_000 }, async () => {
  const { run, errors } = await open("commissions.html"), given = await input("atelier-os", "commissions");
  const tab = tabField(given.columns);
  assert.ok(tab !== null, "commissions have a short status");
  for (const value of [...tab.values, ""]) {
    await run(`$('[data-tab-of="${tab.key}"][data-tab-value="${value}"]').click()`);
    const left = visibleRows(reduceTable(createTable(given.columns, given.rows, []), { type: "filter", key: tab.key,
      values: value === "" ? [] : [value] }));
    const sums = columnTotals(given.columns, left).flatMap((t, i) => { const c = given.columns[i]?.currency ?? null;
      return given.columns[i]?.kind === "money_minor" && c !== null ? [formatMinor(t ?? toMinor(0n), c)] : []; });
    assert.deepEqual(await run(
      `return { rows: shown("tbody tr").length, count: $("[data-shown-count]").textContent, sums: all("[data-total-of]").map((c) => c.textContent), on: ` +
        `all("[data-tab-of][aria-pressed=true]").map((b) => b.dataset.tabValue) }`), { rows: left.length, count: String(left.length), sums, on: [value] },
          value || "all");
  }
  assert.deepEqual(errors, []);
});

test("choosing a figure shows its chart", { timeout: 60_000 }, async () => {
  const { run, errors } = await open("pulse.html");
  const keys = await run<string[]>(`return all("[data-kpi]").map((k) => k.dataset.kpi)`);
  for (const key of keys) assert.deepEqual(await run(`$('[data-kpi="${key}"]').click(); return [shown("[data-chart]").map((c) => c.dataset.chart), all("[
    data-kpi][aria-pressed=true]").length]`), [[key], 1]);
  assert.deepEqual(errors, []);
});

test("choosing a decision shows that one, and the list says how it went", { timeout: 60_000 }, async () => {
  const { run, errors } = await open("approvals.html");
  const ids = await run<string[]>(`return all("[data-pick]").map((a) => a.dataset.pick)`);
  assert.ok(ids.length > 1);
  for (const id of ids) assert.deepEqual(await run(`$('[data-pick="${id}"]').click(); return [shown("[data-item]").map((i) => i.dataset.item), all("[
    data-pick][aria-current]").map((a) => a.dataset.pick)]`), [[id], [id]]);
  const words = await run(
    `const i = all("[data-item]").find((x) => x.dataset.reversibility !== "one_way_door"), a = $('[data-pick="' + i.dataset.item + '"] ` +
      `[data-pick-state]'), before = a.textContent; i.querySelector("[data-decide=approve]").click(); const after = a.textContent; ` +
        `i.querySelector("[data-undo]").click(); return [after, a.textContent === before]`);
  assert.deepEqual(words, ["Approved", true]);
  assert.deepEqual(errors, []);
});

test("a record opens, shows its tabs and closes to where it was", { timeout: 60_000 }, async () => {
  const { run, errors } = await open("patrons.html");
  await run(`$("[data-open]").focus(); $("[data-open]").click()`);
  assert.deepEqual(await run(
    `return [$("[data-drawer]").hidden, $("[data-drawer-title]").textContent === $("[data-open] .ui-record-title").textContent, ` +
      `shown("[data-drawer-content] [role=tabpanel]").length]`), [false, true, 1]);
  await run(`all("[data-drawer-content] [role=tab]").pop().click()`);
  assert.deepEqual(await run(`return shown("[data-drawer-content] [role=tabpanel]").map((p) => p.dataset.panel)`),
    [await run(`return all("[data-drawer-content] [role=tab]").pop().dataset.tab`)]);
  await run(`$("[data-close]").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  assert.deepEqual(await run(`return [$("[data-drawer]").hidden, document.activeElement === $("[data-open]")]`), [true, true]);
  assert.deepEqual(errors, []);
});

test("a form holds you at a wrong answer and sends once at the end", { timeout: 60_000 }, async () => {
  for (const page of ["intake.html", "visit-intake.html"]) {
    const { run, errors } = await open(page);
    await run(`$("[data-next]").click()`);
    assert.equal(await run(`return shown("[data-step]")[0].dataset.step`), "0", page);
    assert.ok((await run<number>(`return shown(".ui-error").filter((e) => e.textContent.endsWith("is required")).length`)) > 0, page);
    const fill = `for (const f of shown("[data-step] [data-field]")) { const d = f.dataset; f.value = f.tagName === "SELECT" ? f.options[1].value : ` +
      `d.kind === "date" ? "2026-12-22" : d.format === "email" ? "sam@example.com" : d.kind === "int" ? "20" : d.kind === "money_minor" ? "200" : "Sam"; ` +
        `f.dispatchEvent(new Event("change", { bubbles: true })) }`;
    const steps = await run<number>(`return all("[data-step]").length`);
    for (let i = 1; i < steps; i++) { await run(`${fill} $("[data-next]").click()`); assert.equal(await run(`return shown("[data-step]")[
      0].dataset.step`), String(i), `${page} step ${i}`); }
    await run(`${fill} $("[data-submit]").click()`);
    assert.deepEqual(await run(`return [$("[data-wizard-form]").hidden, $(".ui-sent h3").textContent]`), [true, "Sent"], page);
    assert.deepEqual(errors, [], page);
  }
});

test("a decision counts, needs its reason, and is final when it says so", { timeout: 60_000 }, async () => {
  for (const page of ["approvals.html", "changes.html"]) {
    const { run, errors } = await open(page), counts = () =>
      run<number[]>(`return ["pending", "approved", "rejected"].map((k) => Number($("[data-count=" + k + "]").textContent))`);
    const [waiting = 0] = await counts();
    const ways = await run<string[]>(`return all("[data-item]").map((i) => i.dataset.reversibility)`);
    const final = ways.indexOf("one_way_door"), other = ways.findIndex((w) => w !== "one_way_door");
    const item = (i: number): string => `const item = all("[data-item]")[${i}], press = (s) => item.querySelector(s).click();`;
    if (final >= 0) {
      await run(`${item(final)} press("[data-decide=approve]")`);
      assert.equal(await run(`${item(final)} return item.querySelector("[data-error]").textContent`), "This cannot be undone. Confirm to approve.", page);
      await run(`${item(final)} press("[data-confirm]"); press("[data-decide=approve]")`);
      assert.deepEqual(await counts(), [waiting - 1, 1, 0], page);
      assert.equal(await run(`${item(final)} return item.querySelectorAll("[data-undo]").length`), 0, page);
    }
    assert.ok(other >= 0, `${page} has nothing that can be undone`);
    const done = final >= 0 ? 1 : 0;
    await run(`${item(other)} press("[data-decide=reject]"); press("[data-decide=reject]")`);
    assert.deepEqual(await counts(), [waiting - done, done, 0], `${page}: no reason yet`);
    await run(`${item(other)} item.querySelector("[data-reason]").value = "Too early"; press("[data-decide=reject]")`);
    assert.deepEqual(await counts(), [waiting - done - 1, done, 1], page);
    await run(`${item(other)} press("[data-undo]")`);
    assert.deepEqual(await counts(), [waiting - done, done, 0], `${page}: undone`);
    assert.deepEqual(errors, [], page);
  }
});

test("without live a page has no script, and with it nothing is asked of a server", async () => {
  for (const app of await readdir("examples")) {
    for (const [name, text] of Object.entries(loadExample(app).files)) if (name.endsWith(".html")) assert.doesNotMatch(text, /<script/, name);
    for (const [name, text] of Object.entries(loadExample(app, true).files)) if (name.endsWith(".html") && name !== "index.html") {
      assert.equal(text.match(/<script>/g)?.length, 1, name); assert.doesNotMatch(text, /fetch\(|XMLHttpRequest|sendBeacon|https?:/, name); }
  }
});
