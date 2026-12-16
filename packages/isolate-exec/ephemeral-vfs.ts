// Zero-disk CoW In-Memory VFS Overlay + Shell-Drop Residency Manager (1,000-agent memory density).
export type BaseSnapshot = Readonly<{ files: ReadonlyMap<string, string>; totalBytes: number }>;
export interface OverlayPatch {
  readonly agentId: string;
  readonly writes: Readonly<Record<string, string>>;
  readonly deletes: readonly string[];
  readonly deltaBytes: number;
}
export type VfsGrepHit = Readonly<{ path: string; line: number; text: string }>;
export interface VfsView {
  readonly agentId: string;
  readonly readFile: (p: string) => string | null;
  readonly writeFile: (p: string, c: string) => void;
  readonly deleteFile: (p: string) => boolean;
  readonly exists: (p: string) => boolean;
  readonly listFiles: (prefix?: string) => readonly string[];
  readonly grep: (needle: string, prefix?: string) => readonly VfsGrepHit[];
  readonly snapshotDiff: () => OverlayPatch;
}
export interface ResidencyStats {
  readonly agentCount: number;
  readonly activeResidentViews: number;
  readonly baseFileCount: number;
  readonly baseBytes: number;
  readonly totalDeltaBytes: number;
  readonly avgDeltaBytesPerAgent: number;
  readonly totalMaterializations: number;
  readonly totalShellDrops: number;
  readonly naiveFullCopyBytes: number;
  readonly memorySavedPct: number;
}
type Agent = {
  readonly writes: Map<string, string>;
  readonly deletes: Set<string>;
  resident: boolean;
  mats: number;
  drops: number;
};

const blen = (s: string): number => Buffer.byteLength(s);

export function normalizeVfsPath(raw: string): string {
  const c = raw.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  const parts = c.split("/");
  if (!c || c.startsWith("/") || c.includes("\0") || parts.some((p) => !p || p === "." || p === "..")) {
    throw new Error(`INVALID_VFS_PATH: ${raw}`);
  }
  return parts.join("/");
}

export function createBaseSnapshot(files: Readonly<Record<string, string>>): BaseSnapshot {
  const map = new Map<string, string>();
  let totalBytes = 0;
  for (const [k, v] of Object.entries(files)) {
    const nk = normalizeVfsPath(k);
    map.set(nk, v);
    totalBytes += blen(nk) + blen(v);
  }
  return { files: map, totalBytes };
}

function deltaBytes(w: ReadonlyMap<string, string>, d: ReadonlySet<string>): number {
  let b = 0;
  for (const [k, v] of w) b += blen(k) + blen(v);
  for (const k of d) b += blen(k);
  return b;
}

export class ShellDropResidencyManager {
  readonly #base: BaseSnapshot;
  readonly #agents = new Map<string, Agent>();
  constructor(base: BaseSnapshot) {
    this.#base = base;
  }
  #get(id: string): Agent {
    const a = this.#agents.get(id);
    if (!a) throw new Error(`UNKNOWN_AGENT_OVERLAY: ${id}`);
    return a;
  }
  #put(id: string, writes: Map<string, string>, deletes: Set<string>): void {
    if (!id.trim()) throw new Error("INVALID_AGENT_ID");
    if (this.#agents.has(id)) throw new Error(`DUPLICATE_AGENT_OVERLAY: ${id}`);
    this.#agents.set(id, { writes, deletes, resident: false, mats: 0, drops: 0 });
  }

  spawnAgent(
    id: string,
    init?: Readonly<{ writes?: Readonly<Record<string, string>>; deletes?: readonly string[] }>,
  ): void {
    const w = new Map<string, string>(),
      d = new Set<string>();
    for (const [k, v] of Object.entries(init?.writes ?? {})) {
      const nk = normalizeVfsPath(k);
      if (this.#base.files.get(nk) !== v) w.set(nk, v);
    }
    for (const k of init?.deletes ?? []) {
      const nk = normalizeVfsPath(k);
      w.delete(nk);
      if (this.#base.files.has(nk)) d.add(nk);
    }
    this.#put(id, w, d);
  }

  forkAgent(srcId: string, dstId: string): void {
    const s = this.#get(srcId);
    this.#put(dstId, new Map(s.writes), new Set(s.deletes));
  }

  hasAgent(id: string): boolean {
    return this.#agents.has(id);
  }
  dropAgent(id: string): boolean {
    return this.#agents.delete(id);
  }

  diffOf(id: string): OverlayPatch {
    const a = this.#get(id),
      writes: Record<string, string> = {};
    for (const k of [...a.writes.keys()].toSorted()) {
      const v = a.writes.get(k);
      if (v !== undefined) writes[k] = v;
    }
    return { agentId: id, writes, deletes: [...a.deletes].toSorted(), deltaBytes: deltaBytes(a.writes, a.deletes) };
  }

  async withEphemeralView<T>(id: string, fn: (view: VfsView) => T | Promise<T>): Promise<T> {
    const a = this.#get(id);
    if (a.resident) throw new Error(`AGENT_VIEW_ALREADY_RESIDENT: ${id}`);
    let dropped = false;
    const live = (): void => {
      if (dropped) throw new Error(`VFS_VIEW_RELEASED: ${id}`);
    };
    const readFile = (p: string): string | null => {
      live();
      const k = normalizeVfsPath(p);
      return a.deletes.has(k) ? null : (a.writes.get(k) ?? this.#base.files.get(k) ?? null);
    };
    const writeFile = (p: string, c: string): void => {
      live();
      const k = normalizeVfsPath(p);
      a.deletes.delete(k);
      if (this.#base.files.get(k) === c) a.writes.delete(k);
      else a.writes.set(k, c);
    };
    const deleteFile = (p: string): boolean => {
      live();
      const k = normalizeVfsPath(p);
      const had = !a.deletes.has(k) && (a.writes.has(k) || this.#base.files.has(k));
      a.writes.delete(k);
      if (this.#base.files.has(k)) a.deletes.add(k);
      return had;
    };
    const listFiles = (pre?: string): readonly string[] => {
      live();
      const np = pre ? normalizeVfsPath(pre) : "",
        keys = new Set<string>(a.writes.keys());
      for (const k of this.#base.files.keys()) if (!a.deletes.has(k)) keys.add(k);
      return [...keys].filter((k) => !np || k.startsWith(np)).toSorted();
    };
    const grep = (q: string, pre?: string): readonly VfsGrepHit[] => {
      live();
      if (!q) return [];
      const hits: VfsGrepHit[] = [];
      for (const p of listFiles(pre)) {
        const b = readFile(p);
        if (b === null || !b.includes(q)) continue;
        const ls = b.split("\n");
        for (let i = 0; i < ls.length; i++)
          if ((ls[i] ?? "").includes(q)) hits.push({ path: p, line: i + 1, text: ls[i] ?? "" });
      }
      return hits;
    };
    a.resident = true;
    a.mats += 1;
    try {
      return await fn({
        agentId: id,
        readFile,
        writeFile,
        deleteFile,
        exists: (p) => readFile(p) !== null,
        listFiles,
        grep,
        snapshotDiff: () => {
          live();
          return this.diffOf(id);
        },
      });
    } finally {
      dropped = true;
      a.resident = false;
      a.drops += 1;
    }
  }

  stats(): ResidencyStats {
    let active = 0,
      totalDelta = 0,
      mats = 0,
      drops = 0;
    for (const a of this.#agents.values()) {
      if (a.resident) active += 1;
      totalDelta += deltaBytes(a.writes, a.deletes);
      mats += a.mats;
      drops += a.drops;
    }
    const n = this.#agents.size,
      naive = n * this.#base.totalBytes,
      actual = this.#base.totalBytes + totalDelta;
    const saved = naive <= 0 ? 0 : Math.max(0, Math.round(((naive - actual) / naive) * 1000) / 10);
    return {
      agentCount: n,
      activeResidentViews: active,
      baseFileCount: this.#base.files.size,
      baseBytes: this.#base.totalBytes,
      totalDeltaBytes: totalDelta,
      avgDeltaBytesPerAgent: n === 0 ? 0 : Math.round(totalDelta / n),
      totalMaterializations: mats,
      totalShellDrops: drops,
      naiveFullCopyBytes: naive,
      memorySavedPct: saved,
    };
  }
}
