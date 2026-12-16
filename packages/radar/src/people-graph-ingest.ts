// Multiplier #5: People Graph -> OSS Radar intake harvester (siso.radar.intake-proposal/1).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isRecord, parseJson, readJsonFile } from "../../contract/contract.api.ts";
import { parseGithubRepo } from "./harvest.ts";

export interface GoalDomain {
  id: string;
  title: string;
  domain: string;
  metric: string;
  roiWeight: number;
}
export interface IntakeProposal {
  candidateId: string;
  slug: string;
  repoUrl: string;
  score: number;
  matchedGoals: readonly { goalId: string; domain: string; roiWeight: number; matchedKeywords: readonly string[] }[];
  bottleneckDomain: string;
  provenance: readonly string[];
  speakers: readonly string[];
  sampleClaims: readonly string[];
  mentionCount: number;
  capBoxFalsifier: string;
  suggestedRadarEntry: {
    id: string;
    name: string;
    dimension: string;
    bottleneck: null;
    status: "RADAR";
    grade: "UNVERIFIED";
    receipt: null;
    repo: string;
    falsifier: string;
    note: string;
  };
}
export interface PeopleGraphIngestReport {
  schema: "siso.radar.intake-proposal/1";
  generatedAt: string;
  scannedFiles: number;
  totalReposFound: number;
  dedupedExistingCount: number;
  dedupedArchivedCount: number;
  proposals: readonly IntakeProposal[];
}
export interface PeopleGraphIngestOptions {
  peopleGraphDir: string;
  radarDir: string;
  physicsBreakersPath?: string;
  impossibleGoalsPath?: string;
  limit?: number;
  nowIso: string;
}

const GH_RE = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/gu;
const SKIP_O = new Set(
  (
    "about apps blog docs enterprise events explore features issues login marketplace new orgs pricing pulls " +
    "search security settings signup site solutions sponsors team topics trending users"
  ).split(" "),
);
const SKIP_R = new Set(
  "actions blob commit commits discussions issues orgs packages projects pull pulls releases search settings sponsors stars tab tree wiki".split(
    " ",
  ),
);
const KW: Readonly<Record<string, readonly string[]>> = {
  "bedrock-verification": "mutant mutation verify test fuzz eval benchmark oracle sandbox harness".split(" "),
  "agent-dx":
    "agent agents token context skill skills prompt mcp cli harness workflow compact router codex claude".split(" "),
  "inner-loop": "typecheck lint ast compiler tsc tsgo oxc build cache wasm rust speed latency fast".split(" "),
  "security-gates": "security secret sandbox permission policy auth isolation audit guard leak rls".split(" "),
  "code-quality": "quality refactor deadcode static analysis review grade schema invariant sql diff merge git".split(
    " ",
  ),
};
const DIM: Readonly<Record<string, string>> = {
  "bedrock-verification": "D06",
  "agent-dx": "D10",
  "inner-loop": "D05",
  "security-gates": "D08",
  "code-quality": "D12",
};
const TARGET = new Set(["summary.md", "claims.jsonl", "meta.json", "DOC.md"]);

const str = (o: Record<string, unknown>, k: string): string => (typeof o[k] === "string" ? o[k] : "");
const num = (o: Record<string, unknown>, k: string, d: number): number =>
  typeof o[k] === "number" && Number.isFinite(o[k]) ? o[k] : d;
const sArr = (v: unknown): string =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").join(" ") : "";
const words = (t: string): Set<string> =>
  new Set(
    t
      .toLowerCase()
      .split(/[^a-z0-9]+/u)
      .filter((w) => w.length >= 3),
  );
const toId = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64)
    .replace(/-+$/gu, "") || "candidate";

function normSlug(raw: string): string | null {
  const [o = "", r = "", x] = raw
    .trim()
    .replace(/[.,;:!?)'"`\]>]+$/u, "")
    .replace(/\.git$/iu, "")
    .split("/");
  if (x !== undefined || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,38}$/u.test(o) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/u.test(r))
    return null;
  return SKIP_O.has(o.toLowerCase()) || SKIP_R.has(r.toLowerCase()) ? null : `${o}/${r}`;
}

export function extractGithubSlugs(text: string): string[] {
  const seen = new Map<string, string>();
  for (const m of text.matchAll(GH_RE)) {
    const s = normSlug(m[1] ?? "");
    if (s && !seen.has(s.toLowerCase())) seen.set(s.toLowerCase(), s);
  }
  return [...seen.values()];
}

export function collectKnownAndArchivedSlugs(
  radarDir: string,
  physicsPath?: string,
): { existing: ReadonlySet<string>; archived: ReadonlySet<string> } {
  const existing = new Set<string>(),
    archived = new Set<string>(),
    cp = join(radarDir, "candidates.json");
  const add = (arr: unknown): void => {
    if (Array.isArray(arr))
      for (const r of arr)
        if (isRecord(r)) {
          const s = parseGithubRepo(str(r, "repo") || undefined);
          if (s) existing.add(s.toLowerCase());
        }
  };
  if (existsSync(cp)) {
    const d = readJsonFile(cp);
    if (isRecord(d)) add(d["candidates"]);
  }
  if (physicsPath && existsSync(physicsPath)) {
    const d = readJsonFile(physicsPath);
    if (isRecord(d)) {
      add(d["candidates"]);
      if (Array.isArray(d["archivedDoNotBuildOn"]))
        for (const it of d["archivedDoNotBuildOn"])
          if (typeof it === "string") {
            const h = normSlug(it.trim().split(/\s+/u)[0] ?? "");
            if (h) archived.add(h.toLowerCase());
            for (const e of extractGithubSlugs(it)) archived.add(e.toLowerCase());
          }
    }
  }
  return { existing, archived };
}

export function loadGoalDomains(path: string): GoalDomain[] {
  if (!existsSync(path)) return [];
  const d = readJsonFile(path),
    out: GoalDomain[] = [];
  if (isRecord(d) && Array.isArray(d["goals"]))
    for (const r of d["goals"])
      if (isRecord(r) && str(r, "id") && str(r, "domain")) {
        out.push({
          id: str(r, "id"),
          domain: str(r, "domain"),
          title: str(r, "title"),
          metric: str(r, "metric"),
          roiWeight: num(r, "roiWeight", 1),
        });
      }
  return out;
}

type Acc = {
  slug: string;
  prov: Set<string>;
  spk: Set<string>;
  claims: Set<string>;
  sig: Set<string>;
  n: number;
  ver: number;
  imp: number;
};
function addM(
  map: Map<string, Acc>,
  slug: string,
  rel: string,
  spk: string,
  claim: string,
  sig: string,
  imp: number,
  ver: boolean,
): void {
  const k = slug.toLowerCase(),
    a = map.get(k) ?? {
      slug,
      prov: new Set(),
      spk: new Set(),
      claims: new Set(),
      sig: new Set(),
      n: 0,
      ver: 0,
      imp: 0,
    };
  map.set(k, a);
  a.prov.add(rel);
  a.n += 1;
  if (spk && spk !== "unknown") a.spk.add(spk);
  if (claim.trim() && a.claims.size < 8) a.claims.add(claim.trim().slice(0, 240));
  if (sig.trim() && a.sig.size < 24) a.sig.add(sig.slice(0, 500));
  if (ver) a.ver += 1;
  if (imp > 0) a.imp += imp;
}

function scanFile(root: string, fp: string, repos: Map<string, Acc>): void {
  const rel = relative(root, fp).replaceAll("\\", "/"),
    text = readFileSync(fp, "utf8");
  if (fp.endsWith(".jsonl")) {
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let row: unknown;
      try {
        row = parseJson(line);
      } catch {
        continue;
      }
      if (!isRecord(row)) continue;
      const cl = str(row, "claim"),
        sig = `${cl} ${sArr(row["topics"])} ${sArr(row["tags"])} ${str(row, "primary_topic")}`;
      for (const s of extractGithubSlugs(`${str(row, "source")} ${cl} ${str(row, "quote")}`))
        addM(repos, s, rel, str(row, "speaker"), cl, sig, num(row, "importance", 1), row["quote_verified"] === true);
    }
    return;
  }
  if (fp.endsWith("meta.json")) {
    let raw: unknown;
    try {
      raw = parseJson(text);
    } catch {
      return;
    }
    if (!isRecord(raw) || !str(raw, "url")) return;
    const t = str(raw, "title");
    for (const s of extractGithubSlugs(str(raw, "url")))
      addM(repos, s, rel, str(raw, "person"), t ? `Repo: ${t}` : "", `${t} ${sArr(raw["topics"])}`, 2, false);
    return;
  }
  const slugs = extractGithubSlugs(text);
  if (!slugs.length) return;
  const ls = text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
    first = ls.find((l) => !l.startsWith("#") && !l.startsWith("http")) ?? ls[0] ?? "";
  for (const s of slugs)
    addM(repos, s, rel, rel.startsWith("library/") ? (rel.split("/")[1] ?? "") : "", first, text, 2, false);
}

export function buildCapBoxFalsifierTemplate(id: string): string {
  const safe = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id) ? id : "candidate";
  return (
    `node bin/siso.ts x cap-box -- node packages/radar/bin/siso-radar-bench.ts --candidate ${safe} --baseline-cmd "<BASE>" ` +
    `--candidate-cmd "<CAND>" --expect "<REGEX>" --planted-cmd "<PLANTED>" ` +
    `--planted-expect "<FAIL_REGEX>" --runs 5`
  );
}

export function ingestPeopleGraph(opt: PeopleGraphIngestOptions): PeopleGraphIngestReport {
  const root = resolve(opt.peopleGraphDir),
    limit = opt.limit ?? 20;
  if (!existsSync(root)) throw new Error(`people-graph dir not found: ${opt.peopleGraphDir}`);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("limit must be 1..200");
  const files: string[] = [],
    kb = join(root, "KNOWLEDGE.md");
  if (existsSync(kb)) files.push(kb);
  const walk = (dir: string, d: number): void => {
    if (d > 4) return;
    for (const e of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name.startsWith(".")) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (d > 0 || e.name === "library") walk(full, d + 1);
      } else if (e.isFile() && TARGET.has(e.name)) files.push(full);
    }
  };
  walk(root, 0);
  const repos = new Map<string, Acc>();
  for (const f of files) scanFile(root, f, repos);
  const { existing, archived } = collectKnownAndArchivedSlugs(opt.radarDir, opt.physicsBreakersPath);
  const goals = opt.impossibleGoalsPath ? loadGoalDomains(opt.impossibleGoalsPath) : [];
  let dedupedExistingCount = 0,
    dedupedArchivedCount = 0;
  const proposals: IntakeProposal[] = [];

  for (const [key, acc] of repos.entries()) {
    if (archived.has(key)) {
      dedupedArchivedCount += 1;
      continue;
    }
    if (existing.has(key)) {
      dedupedExistingCount += 1;
      continue;
    }
    const toks = words(`${acc.slug} ${[...acc.sig].join(" ")}`),
      matched: IntakeProposal["matchedGoals"][number][] = [];
    let gScore = 0;
    for (const g of goals) {
      const kws = new Set<string>(KW[g.domain] ?? []);
      for (const w of words(`${g.domain} ${g.title} ${g.metric}`)) if (w.length >= 4) kws.add(w);
      const hits = [...kws].toSorted().filter((k) => toks.has(k));
      if (!hits.length) continue;
      matched.push({ goalId: g.id, domain: g.domain, roiWeight: g.roiWeight, matchedKeywords: hits });
      gScore += g.roiWeight * Math.min(4, hits.length);
    }
    const matchedGoals = matched.toSorted(
      (x, y) =>
        y.roiWeight * y.matchedKeywords.length - x.roiWeight * x.matchedKeywords.length ||
        y.roiWeight - x.roiWeight ||
        (x.goalId < y.goalId ? -1 : 1),
    );
    const domain = matchedGoals[0]?.domain ?? "agent-dx",
      candidateId = toId(acc.slug),
      repoUrl = `https://github.com/${acc.slug}`,
      provenance = [...acc.prov].toSorted();
    const score =
      Math.round(
        (gScore +
          Math.min(6, acc.prov.size) * 4 +
          Math.min(4, acc.spk.size) * 3 +
          Math.min(5, acc.ver) * 1.5 +
          (acc.n > 0 ? Math.min(5, acc.imp / acc.n) : 0)) *
          100,
      ) / 100;
    proposals.push({
      candidateId,
      slug: acc.slug,
      repoUrl,
      score,
      matchedGoals,
      bottleneckDomain: domain,
      provenance,
      speakers: [...acc.spk].toSorted(),
      sampleClaims: [...acc.claims].slice(0, 3),
      mentionCount: acc.n,
      capBoxFalsifier: buildCapBoxFalsifierTemplate(candidateId),
      suggestedRadarEntry: {
        id: candidateId,
        name: `${acc.slug} (People Graph)`,
        dimension: DIM[domain] ?? "D10",
        bottleneck: null,
        status: "RADAR",
        grade: "UNVERIFIED",
        receipt: null,
        repo: repoUrl,
        falsifier: `5 cap-box runs on ${domain} fail >=1.5x speedup, >=30% token cut, or planted check`,
        note: `People Graph (${provenance.length} src); goals: ${matchedGoals.map((g) => g.goalId).join(", ") || "unmapped"}.`,
      },
    });
  }
  return {
    schema: "siso.radar.intake-proposal/1",
    generatedAt: opt.nowIso,
    scannedFiles: files.length,
    totalReposFound: repos.size,
    dedupedExistingCount,
    dedupedArchivedCount,
    proposals: proposals
      .toSorted(
        (a, b) =>
          b.score - a.score ||
          b.matchedGoals.length - a.matchedGoals.length ||
          b.provenance.length - a.provenance.length ||
          (a.slug < b.slug ? -1 : 1),
      )
      .slice(0, limit),
  };
}
