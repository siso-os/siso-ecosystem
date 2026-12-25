// `siso-new` core: preflight -> compile (EDG + UI + agent boot files) -> write -> commit #1 -> verify.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseJson, sha256 } from "../../../packages/contract/contract.api.ts";
import { compile, EdgRefusal, formatCounterexample, parseSpecText, verifyEmitted } from "../../../packages/edg/index.ts";
import { init } from "../../../packages/kit/index.ts";
import { emitUiRecipe } from "../../../packages/ui-recipes/index.ts";
import { dayZeroFiles, loadDayZeroInputs, SELF_CHECK, STARTER_EXPORTS, verifyDayZero } from "./day-zero.ts";
import type { DayZeroInputs } from "./day-zero.ts";
import { crossCheckPackGraph } from "./pack-graph.ts";
import { isRec, mergeOverlay, PACK_CONTRACT, scanLeaks, validateCostCap, validatePack } from "./pack-contract.ts";
export class BirthRefusal extends Error {
  readonly phase: string; readonly errors: readonly string[];
  constructor(phase: string, errors: readonly string[]) {
    super(`siso-new REFUSED at ${phase}: ${errors.length} error(s)\n  ${errors.join("\n  ")}`);
    this.name = "BirthRefusal"; this.phase = phase; this.errors = errors;
  }
}
export interface BirthOptions {
  readonly client: string; readonly packDir: string; readonly outDir: string; readonly overlay?: unknown;
  readonly dailyCapCents: unknown; readonly monthlyCapCents: unknown;
  readonly commitDate?: string; readonly clock?: () => number; readonly git?: string;
  /** Store catalog for the Day-0 modules.json; defaults to the kit's corpus/store/starter-25-blocks.json. */
  readonly storeCatalog?: string;
}
export interface BirthReceipt {
  readonly schema: "siso.birth-receipt/1"; readonly client: string; readonly pack: string; readonly contract: number;
  readonly specSha256: string; readonly treeSha256: string; readonly commit: string; readonly files: readonly string[]; readonly bytes: number;
  readonly proofCells: { readonly plan: number; readonly artifact: number };
  readonly timingsMs: { readonly preflight: number; readonly compile: number; readonly write: number; readonly commit: number; readonly verify: number };
}

const CLIENT_RE = /^[a-z][a-z0-9-]{1,40}$/;
const json = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;

function readJson(path: string, errs: string[]): unknown {
  if (!existsSync(path)) { errs.push(`missing ${path.split("/").slice(-2).join("/")}`); return undefined; }
  try {
    return parseJson(readFileSync(path, "utf8"));
  } catch (e) {
    errs.push(`${path.split("/").slice(-2).join("/")} is not JSON: ${String(e)}`);
    return undefined;
  }
}

function git(bin: string, cwd: string, args: readonly string[], date: string | undefined): string {
  const env: { [k: string]: string } = {
    PATH: process.env["PATH"] ?? "", HOME: cwd, TZ: "UTC", LANG: "C",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
  };
  if (date !== undefined) { env["GIT_AUTHOR_DATE"] = date; env["GIT_COMMITTER_DATE"] = date; }
  const base = ["-c", "user.name=siso-birth", "-c", "user.email=birth@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
  const r = spawnSync(bin, [...base, ...args], { cwd, env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) throw new BirthRefusal("commit", [`git ${args[0] ?? ""} failed: ${(r.stderr || String(r.error)).trim()}`]);
  return r.stdout;
}

interface Bundle {
  readonly files: Map<string, string>;
  readonly specSha256: string;
  readonly cells: BirthReceipt["proofCells"];
}

interface Preflight {
  readonly pack: unknown; readonly demo: unknown; readonly specText: string; readonly costCap: unknown;
  readonly dayZero: DayZeroInputs; readonly caps: { readonly daily: number; readonly monthly: number };
}
const intOr0 = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) ? v : 0);

function preflight(o: BirthOptions): Preflight {
  const errs: string[] = [];
  if (!CLIENT_RE.test(o.client)) throw new BirthRefusal("preflight", [`invalid client slug "${o.client}" (lowercase kebab, 2..41 chars)`]);
  const base = readJson(join(o.packDir, "pack.json"), errs);
  const demo = readJson(join(o.packDir, "demo.json"), errs);
  const edgPath = join(o.packDir, "edg.json");
  const specText = existsSync(edgPath) ? readFileSync(edgPath, "utf8") : "";
  if (specText === "") errs.push("missing edg.json (every industry pack ships its domain graph)");
  if (errs.length > 0) throw new BirthRefusal("preflight", errs);
  let pack = base;
  if (o.overlay !== undefined) {
    const merged = mergeOverlay(base, o.overlay);
    if (!merged.ok) throw new BirthRefusal("overlay", merged.errors);
    pack = merged.pack;
  }
  const costCap = {
    schema: "siso.bifrost-cost-cap/1", client: o.client, currency: "USD",
    dailyCapCents: o.dailyCapCents, monthlyCapCents: o.monthlyCapCents,
    onExceed: "refuse", requireAttribution: true, listPriceBilling: true,
  };
  errs.push(...validatePack(pack, demo), ...validateCostCap(costCap, o.client));
  try {
    errs.push(...crossCheckPackGraph(pack, parseSpecText(specText)));
  } catch (e) {
    errs.push(`edg.json: ${e instanceof Error ? e.message : String(e)}`);
  }
  const dayZero = loadDayZeroInputs(o.packDir, o.storeCatalog, errs);
  if (errs.length > 0 || dayZero === null) throw new BirthRefusal("preflight", errs);
  return { pack, demo, specText, costCap, dayZero, caps: { daily: intOr0(o.dailyCapCents), monthly: intOr0(o.monthlyCapCents) } };
}

function bundle(o: BirthOptions, pre: ReturnType<typeof preflight>): Bundle {
  let compiled;
  try {
    compiled = compile(pre.specText);
  } catch (e) {
    if (e instanceof EdgRefusal) throw new BirthRefusal("compile", e.proof.violations.map(formatCounterexample));
    throw new BirthRefusal("compile", [e instanceof Error ? e.message : String(e)]);
  }
  const ui = emitUiRecipe(pre.specText, { react: false });
  const packRec = isRec(pre.pack) ? pre.pack : {};
  const packRef = `${String(packRec["id"])}@${String(packRec["version"])}`;
  const clientGuide = `# ${o.client}\n\nBorn via \`siso-new\` from \`${packRef}\` (PACK_CONTRACT=${PACK_CONTRACT}).\n`
    + "- Read `REPO-MAP.md` first before grepping; log regressions in `SCARS.json` with a real `machineGuard`.\n"
    + "- Edit `edg/graph.edg.json` and recompile; never hand-edit `edg/out/*` or `ui/*`.\n"
    + "- Spend is fail-closed under `cost-cap.json` (integer minor units, attribution required).\n"
    + "- Day-0 kit: edit `cockpit/roles.json` and re-render; hire blocks into `modules.json` in twin mode first.\n"
    + "- Start every new line of business from `DISCOVERY-INTAKE.json` (20 minutes, CCC wedge first).\n";
  const clientMap = `# REPO-MAP: ${o.client}\n\n<!-- AUTO-GENERATED by siso-new at commit #1. -->\n\n`
    + `- Pack: \`${packRef}\` (\`pack/pack.json\`, \`pack/demo.json\`)\n`
    + `- Domain Graph: \`edg/graph.edg.json\` -> \`edg/out/{schema.sql,policies.sql,handler.ts}\`\n`
    + `- UI Recipes: \`ui/\` (typed SDK, WAL sync, Better Auth adapter)\n`
    + "- To add React hooks and accessible views, run `emitUiRecipe` with `react: true` and import `ui/react.ts` in a React project.\n"
    + `- Guardrails: \`cost-cap.json\`, \`SCARS.json\`, \`AGENTS.md\`, \`gates.config.json\` (prodEntrypoints)\n`
    + "- Day-0 kit: `modules.json` (siso.modules/2), `cockpit/` (roles.json + rendered policy), `DISCOVERY-INTAKE.json`, `ui/design-dna.css`\n"
    + "- Approvals: `db/approvals.sql`, in the schema of the business. Its rules hold in the database: nobody approves their own request, and a decision is\n"
    + "  never edited. The app role gets SELECT and INSERT, an agent's role no INSERT on `approval_decision`. `siso adopt approvals` adds the TypeScript.\n";
  const files = new Map<string, string>([
    ["MAP.md", clientGuide],
    ["REPO-MAP.md", clientMap],
    ["siso.client.json", json({ schema: "siso.client/1", client: o.client, pack: packRef, contract: PACK_CONTRACT, edgSpecSha256: compiled.specSha256 })],
    ["cost-cap.json", json(pre.costCap)],
    ["pack/pack.json", json(pre.pack)],
    ["pack/demo.json", json(pre.demo)],
    ...(o.overlay === undefined ? [] : [["pack/overlay.json", json(o.overlay)] as const]),
    ["edg/graph.edg.json", pre.specText],
    ...[...compiled.files].map(([name, body]) => [`edg/out/${name}`, body] as const),
    ...[...ui.files].map(([name, body]) => [`ui/${name}`, body] as const),
  ]);
  const dzErrs: string[] = [];
  for (const [rel, body] of dayZeroFiles(o.client, pre.caps, pre.dayZero, dzErrs)) {
    if (files.has(rel)) dzErrs.push(`Day-0 file ${rel} collides with a compiled file`);
    files.set(rel, body);
  }
  if (dzErrs.length > 0) throw new BirthRefusal("compile", dzErrs);
  const leaks = [...files].flatMap(([path, body]) => scanLeaks(body, path));
  if (leaks.length > 0) throw new BirthRefusal("compile", leaks);
  return { files, specSha256: compiled.specSha256, cells: compiled.proof.cells };
}

function writeTree({ outDir, client }: BirthOptions, files: Map<string, string>): number {
  for (const [rel, body] of files) {
    const path = join(outDir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  const stamped = init(outDir, { name: client, role: "client", liveHosts: [], trunks: ["main"], owners: [] }, {
    git: false, starter: { test: SELF_CHECK, exports: STARTER_EXPORTS },
  });
  // Include the canonical kit bytes and lock in the receipt. The ignored, machine-local kit locator stays out.
  for (const rel of stamped) files.set(rel, readFileSync(join(outDir, rel), "utf8"));
  return [...files.values()].reduce((n, body) => n + Buffer.byteLength(body), 0);
}

function verifyCommitted(o: BirthOptions, gitBin: string, b: Bundle): void {
  const errs: string[] = [];
  const committed = git(gitBin, o.outDir, ["ls-files", "-z"], undefined).split("\0").filter((p) => p !== "").toSorted();
  const expected = [...b.files.keys()].toSorted();
  if (committed.join("\n") !== expected.join("\n")) errs.push("commit #1 does not contain exactly the emitted files");
  if (git(gitBin, o.outDir, ["status", "--porcelain"], undefined).trim() !== "") errs.push("working tree is not clean after commit #1");
  const blobs = new Map<string, string>();
  const batch = spawnSync(gitBin, ["cat-file", "--batch"], {
    cwd: o.outDir, input: committed.map((rel) => `HEAD:${rel}\n`).join(""), maxBuffer: 64 * 1024 * 1024,
  });
  if (batch.status === 0 && Buffer.isBuffer(batch.stdout)) {
    let off = 0;
    for (const rel of committed) {
      const nl = batch.stdout.indexOf(10, off);
      if (nl < 0) break;
      const parts = batch.stdout.subarray(off, nl).toString("utf8").split(" ");
      off = nl + 1;
      const size = Number(parts[2]);
      if (parts[1] === "blob" && Number.isInteger(size) && size >= 0) {
        blobs.set(rel, batch.stdout.subarray(off, off + size).toString("utf8"));
        off += size + 1;
      }
    }
  }
  const show = (rel: string): string => blobs.get(rel) ?? git(gitBin, o.outDir, ["show", `HEAD:${rel}`], undefined);
  const parse = (rel: string): unknown => parseJson(show(rel));
  const pack = parse("pack/pack.json");
  errs.push(...validatePack(pack, parse("pack/demo.json")).map((e) => `HEAD pack: ${e}`));
  errs.push(...validateCostCap(parse("cost-cap.json"), o.client).map((e) => `HEAD cost-cap: ${e}`));
  const specText = show("edg/graph.edg.json");
  if (sha256(specText) !== b.specSha256) errs.push("HEAD edg graph differs from the compiled graph");
  errs.push(...crossCheckPackGraph(pack, parseSpecText(specText)).map((e) => `HEAD pack<->graph: ${e}`));
  const proof = verifyEmitted(specText, {
    schemaSql: show("edg/out/schema.sql"), policySql: show("edg/out/policies.sql"), handlerSource: show("edg/out/handler.ts"),
  });
  errs.push(...proof.violations.map((v) => `HEAD read-back: ${formatCounterexample(v)}`));
  errs.push(...verifyDayZero(show, committed));
  for (const rel of committed) errs.push(...scanLeaks(show(rel), `HEAD ${rel}`));
  if (errs.length > 0) throw new BirthRefusal("verify", errs);
}

/** Birth one client. Throws BirthRefusal (and leaves nothing behind) unless commit #1 verifies. */
export function birthClient(o: BirthOptions): BirthReceipt {
  const clock = o.clock ?? ((): number => 0);
  const gitBin = o.git ?? "git";
  const t0 = clock();
  const pre = preflight(o);
  const t1 = clock();
  const b = bundle(o, pre);
  const t2 = clock();
  const preExisting = existsSync(o.outDir);
  if (preExisting && readdirSync(o.outDir).length > 0) throw new BirthRefusal("write", [`${o.outDir} is not empty; siso-new never overwrites`]);
  try {
    const bytes = writeTree(o, b.files);
    const t3 = clock();
    git(gitBin, o.outDir, ["init", "-q", "-b", "main"], undefined);
    git(gitBin, o.outDir, ["add", "--all"], undefined);
    const packId = String(isRec(pre.pack) ? pre.pack["id"] : "");
    git(gitBin, o.outDir, ["commit", "-q", "-m", `birth: ${o.client} from ${packId} (PACK_CONTRACT=${PACK_CONTRACT})`], o.commitDate);
    const commit = git(gitBin, o.outDir, ["rev-parse", "HEAD"], undefined).trim();
    const t4 = clock();
    verifyCommitted(o, gitBin, b);
    const t5 = clock();
    const tree = [...b.files].toSorted(([a], [c]) => (a < c ? -1 : 1)).map(([p, body]) => `${p}\0${sha256(body)}`).join("\n");
    const packRec = isRec(pre.pack) ? pre.pack : {};
    return {
      schema: "siso.birth-receipt/1", client: o.client, pack: `${String(packRec["id"])}@${String(packRec["version"])}`, contract: PACK_CONTRACT,
      specSha256: b.specSha256, treeSha256: sha256(tree), commit, files: [...b.files.keys()], bytes, proofCells: b.cells,
      timingsMs: { preflight: t1 - t0, compile: t2 - t1, write: t3 - t2, commit: t4 - t3, verify: t5 - t4 },
    };
  } catch (e) {
    // The directory was absent or empty before this birth, so everything in it is ours to remove.
    if (!preExisting) rmSync(o.outDir, { recursive: true, force: true });
    else for (const entry of readdirSync(o.outDir)) rmSync(join(o.outDir, entry), { recursive: true, force: true });
    throw e;
  }
}
