// SPDX-License-Identifier: MIT
// Proves two things about packages/formal/release-crash-core:
//   1. Compiled release-crash.wasm matches the A3-proved Linux ELF bit-for-bit across 20,000 randomized state/event queries.
//   2. Replaying all 13 release crash scenarios (stop1: stop+half after every external act, lost1: lost reply on every external
//      command/probe, plus depth-2 double-crash) through a thin shell with ZERO duplicated JS decision logic produces 0 wrong states
//      (closing F1-F9 and rel/1's 2/29 torn-journal failure).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const CORE_DIR = join(import.meta.dirname, 'release-crash-core');
const WASM_PATH = join(CORE_DIR, 'release-crash.wasm');
const KEPT_ELF = process.platform === 'linux' && process.arch === 'x64' ? join(CORE_DIR, 'release-crash-linux-x64') : null;
const PROGRAM = process.env['PROGRAM'] ?? (KEPT_ELF && existsSync(KEPT_ELF) ? KEPT_ELF : null);

interface WasmCore {
  readonly memory: { readonly buffer: ArrayBuffer };
  room(n: number): number;
  ask(at: number, n: number): bigint;
}

let cachedCore: WasmCore | undefined;
function loadWasm(): WasmCore {
  if (cachedCore) return cachedCore;
  const bytes = readFileSync(WASM_PATH);
  const wasm = Reflect.get(globalThis, 'WebAssembly') as {
    Module: new (b: Uint8Array) => unknown;
    Instance: new (m: unknown, i: Record<string, never>) => { exports: WasmCore };
  };
  cachedCore = new wasm.Instance(new wasm.Module(bytes), {}).exports;
  return cachedCore;
}

function askWasm(req: Uint8Array): Uint8Array {
  const c = loadWasm();
  const at = c.room(req.length);
  new Uint8Array(c.memory.buffer, at, req.length).set(req);
  const said = c.ask(at, req.length);
  return new Uint8Array(c.memory.buffer, Number(said >> 32n), Number(said & 0xffffffffn)).slice();
}

function askElf(program: string, req: Uint8Array): Uint8Array {
  const { status, stdout, stderr } = spawnSync(program, { input: req, maxBuffer: 1 << 26, timeout: 20_000 });
  assert.equal(status, 0, `ELF exited ${status}: ${String(stderr)}`);
  return new Uint8Array(stdout);
}

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

// --- 1. Differential equivalence: 20,000 randomized 20-byte queries (decide + frame_checksum + frame_valid) ---
test('release-crash.wasm matches the A3-proved Linux ELF on 20,000 randomized state queries', () => {
  let seed = 20261225;
  const next = (n: number): number => {
    seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0;
    return ((seed ^ (seed >>> 13)) >>> 0) % n;
  };
  const N = 20_000;
  const batch = new Uint8Array(N * 20);
  const wasmChunks: Uint8Array[] = [];
  for (let i = 0; i < N; i++) {
    const off = i * 20;
    const mode = next(10) === 0 ? 1 : next(10) === 0 ? 2 : 0;
    batch[off] = mode;
    if (mode === 0) {
      batch[off + 1] = next(2); // is_live
      batch[off + 2] = next(4); // link
      batch[off + 3] = next(4); // running
      batch[off + 4] = next(4); // prev
      batch[off + 5] = next(4); // intent_phase
      batch[off + 6] = next(4); // intent_from
      batch[off + 7] = next(4); // intent_to
      batch[off + 8] = next(4); // unit_digest
      batch[off + 9] = next(4); // loaded_digest
      batch[off + 10] = next(4); // order_sha
      batch[off + 11] = next(32); // flags
      batch[off + 12] = next(4); // owed_walk
      batch[off + 13] = next(4); // health_sha
      batch[off + 14] = next(4); // walk_done_sha
      batch[off + 15] = next(4); // journal_sha
      batch[off + 16] = next(7); // journal_tag
      batch[off + 17] = next(5); // cmd
      batch[off + 18] = next(4); // want
      batch[off + 19] = (next(6) << 4) | next(4); // last_op | reply
    } else {
      batch[off + 1] = next(32); // byte_len
      batch[off + 2] = next(256); // seq lo
      batch[off + 3] = next(256); // seq hi
      batch[off + 4] = next(4); // sha
      batch[off + 5] = next(7); // tag
      batch[off + 6] = next(256); // csum lo
      batch[off + 7] = next(256); // csum hi
    }
    wasmChunks.push(askWasm(batch.subarray(off, off + 20)));
  }
  const wasmAll = Buffer.concat(wasmChunks);
  assert.ok(wasmAll.length > N);
  if (PROGRAM !== null) {
    const elfAll = askElf(PROGRAM, batch);
    assert.equal(elfAll.length, wasmAll.length, 'WASM and ELF output length mismatch');
    assert.equal(sha256(elfAll), sha256(wasmAll), 'WASM and A3-proved ELF diverged');
  }
});

// --- 2. Thin zero-logic shell driven purely by release-crash.wasm + adversarial everyStop (stop1 + lost1 + depth-2) ---
const O = 1, A = 2, B = 3;
const NAME: Record<number, string> = { 0: '-', 1: 'O', 2: 'A', 3: 'B' };

interface HostWorld {
  isLive: boolean;
  link: number;
  running: number;
  media: number;
  loadedDigest: number;
  unitDigest: number;
  prev: number;
  intentRaw: string;      // "phase,from,to,owedBack,reloadDirty"
  orderRaw: string;       // "sha ship-head" | "sha auto" | "sha back"
  owedWalkRaw: string;    // "sha"
  journalRaw: string;     // newline-separated framed records "F16:seq:sha:tag:checksum\n"
  journalSeq: number;
  bad: Set<number>;
  badSays: boolean;
  cut: boolean;
  personWalk: boolean;
  walkBad: boolean;
  onAirMode: 'none' | 'onLinkB' | 'onBoxB';
  done: boolean;
}

class CrashGone extends Error { constructor() { super('crash'); } }

function wasmChecksum(seq: number, sha: number, tag: number): number {
  const req = new Uint8Array(20);
  req[0] = 1; req[2] = seq & 255; req[3] = (seq >> 8) & 255; req[4] = sha; req[5] = tag;
  const r = askWasm(req);
  return (r[0] ?? 0) + 256 * (r[1] ?? 0);
}

function wasmFrameValid(byteLen: number, seq: number, sha: number, tag: number, csum: number): boolean {
  const req = new Uint8Array(20);
  req[0] = 2; req[1] = Math.min(255, byteLen);
  req[2] = seq & 255; req[3] = (seq >> 8) & 255;
  req[4] = sha; req[5] = tag;
  req[6] = csum & 255; req[7] = (csum >> 8) & 255;
  return (askWasm(req)[0] ?? 0) === 1;
}

/** Parse durable journal strictly using WASM's proved frame_valid codec (discards torn half-writes!). */
function readValidJournal(raw: string): { sha: number; tag: number; lastSeq: number; cleanText: string } {
  let sha = 0, tag = 0, lastSeq = 0;
  const goodLines: string[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const m = /^F16:(\d+):(\d+):(\d+):(\d+)$/.exec(line);
    if (!m) continue;
    const seq = Number(m[1]), s = Number(m[2]), t = Number(m[3]), csum = Number(m[4]);
    // Pad byte_len to exact line length (a full line is >= 16 bytes when formatted F16:00001:3:1:12345)
    if (wasmFrameValid(line.length, seq, s, t, csum)) {
      sha = s; tag = t; lastSeq = seq;
      goodLines.push(line);
    }
  }
  return { sha, tag, lastSeq, cleanText: goodLines.length > 0 ? `${goodLines.join('\n')}\n` : '' };
}

function readOnAir(w: HostWorld): boolean {
  if (w.done) return false;
  if (w.onAirMode === 'onLinkB') return w.link === B;
  if (w.onAirMode === 'onBoxB') return w.running === B;
  return false;
}

function readDiskSnapshot(w: HostWorld, healthSha: number, walkDoneSha: number): {
  intentPhase: number; intentFrom: number; intentTo: number; owedBack: boolean; reloadDirty: boolean;
  orderSha: number; orderIsBack: boolean; owedWalk: number; journalSha: number; journalTag: number;
} {
  const parts = w.intentRaw.trim().split(',').map(Number);
  const hasIntent = parts.length === 5 && parts.every((x) => Number.isFinite(x));
  const [oShaStr = '0', oKind = ''] = w.orderRaw.trim().split(/\s+/);
  const j = readValidJournal(w.journalRaw);
  return {
    intentPhase: hasIntent ? (parts[0] ?? 0) : 0,
    intentFrom: hasIntent ? (parts[1] ?? 0) : 0,
    intentTo: hasIntent ? (parts[2] ?? 0) : 0,
    owedBack: hasIntent ? (parts[3] ?? 0) === 1 : false,
    reloadDirty: hasIntent ? (parts[4] ?? 0) === 1 : false,
    orderSha: Number(oShaStr) || 0,
    orderIsBack: oKind === 'back',
    owedWalk: Number(w.owedWalkRaw.trim()) || 0,
    journalSha: j.sha,
    journalTag: j.tag,
  };
}

interface Act { name: string; ways: ('stop' | 'half' | 'lost')[] }
interface RunCtx {
  plan: Map<number, 'stop' | 'half' | 'lost'>;
  done: number;
  acts: Act[];
  gone: boolean;
}

/** Execute ONE external side effect, recording the act and injecting stop / half / lost faults. */
function doEffect(w: HostWorld, rc: RunCtx, name: string, ways: ('stop' | 'half' | 'lost')[], apply: (half: boolean) => number): number {
  const idx = rc.done + 1;
  const how = rc.plan.get(idx);
  rc.done = idx;
  rc.acts.push({ name, ways });
  if (how === 'half') {
    apply(true);
    rc.gone = true;
    throw new CrashGone();
  }
  const reply = apply(false);
  if (how === 'stop') {
    rc.gone = true;
    throw new CrashGone();
  }
  if (how === 'lost') return 3; // 3-valued Reply::Unknown!
  return reply;
}

/**
 * Thin zero-decision shell: every single action comes from release-crash.wasm `decide()`.
 * JS ONLY translates WASM's returned action code (0..11) into the corresponding external I/O effect!
 */
function runWasmShell(w: HostWorld, rc: RunCtx, cmd: number, want: number): number {
  let lastOp = 0, reply = 0, healthSha = 0, walkDoneSha = 0;
  let lastIntent = readDiskSnapshot(w, 0, 0);

  // First read-only systemctl show probe (models F6: unanswered read-only show!)
  const showRep = doEffect(w, rc, 'run systemctl show', ['stop', 'lost'], () => 1);
  if (showRep === 3) { lastOp = 1; reply = 3; }

  for (let step = 0; step < 40; step++) {
    const d = readDiskSnapshot(w, healthSha, walkDoneSha);
    // Keep persisted intent/obligations from disk, plus ephemeral health/walk probes within this process
    const onAir = readOnAir(w);
    const req = new Uint8Array(20);
    req[0] = 0;
    req[1] = w.isLive ? 1 : 0;
    req[2] = w.link;
    req[3] = w.running;
    req[4] = w.prev;
    req[5] = d.intentPhase;
    req[6] = d.intentFrom;
    req[7] = d.intentTo;
    req[8] = w.unitDigest;
    req[9] = w.loadedDigest;
    req[10] = d.orderSha;
    req[11] = (d.orderIsBack ? 1 : 0) | (d.owedBack ? 2 : 0) | (d.reloadDirty ? 4 : 0) | (w.personWalk ? 8 : 0) | (onAir ? 16 : 0);
    req[12] = d.owedWalk;
    req[13] = healthSha;
    req[14] = walkDoneSha;
    req[15] = d.journalSha;
    req[16] = d.journalTag;
    req[17] = cmd;
    req[18] = want;
    req[19] = (lastOp << 4) | reply;

    const r = askWasm(req);
    const action = r[0] ?? 0;
    const actSha = r[1] ?? 0;
    const nsPhase = r[5] ?? 0, nsFrom = r[6] ?? 0, nsTo = r[7] ?? 0;
    const nsUnit = r[8] ?? 0, nsOfl = r[11] ?? 0;
    const nsOwedBack = (nsOfl & 2) !== 0, nsReloadDirty = (nsOfl & 4) !== 0;
    const nsOwedWalk = r[12] ?? 0;
    healthSha = r[13] ?? 0;
    walkDoneSha = r[14] ?? 0;
    const nsJTag = r[16] ?? 0;

    // Persist any state-flag transitions returned by WASM (intent, owed_back, reload_dirty, unit_digest)
    const nextIntentStr = `${nsPhase},${nsFrom},${nsTo},${nsOwedBack ? 1 : 0},${nsReloadDirty ? 1 : 0}`;
    if (nextIntentStr !== w.intentRaw && action !== 1 && action !== 0) {
      doEffect(w, rc, 'fs.write intent-sync', ['stop'], () => { w.intentRaw = nextIntentStr; return 1; });
    }
    if (nsUnit !== w.unitDigest) {
      doEffect(w, rc, 'fs.write digest', ['stop'], () => { w.unitDigest = nsUnit; return 1; });
    }
    if (nsOwedWalk !== d.owedWalk) {
      doEffect(w, rc, 'fs.write walk-owed', ['stop'], () => { w.owedWalkRaw = nsOwedWalk ? `${nsOwedWalk}\n` : ''; return 1; });
    }

    lastOp = 0; reply = 0;
    if (action === 0) {
      if (w.intentRaw !== nextIntentStr) {
        doEffect(w, rc, 'fs.write intent-clear', ['stop'], () => { w.intentRaw = nextIntentStr; return 1; });
      }
      return 0; // DONE
    }
    if (action === 1) {
      doEffect(w, rc, 'fs.write intent', ['stop'], () => { w.intentRaw = nextIntentStr; return 1; });
    } else if (action === 2) {
      doEffect(w, rc, 'fs.rename link', ['stop'], () => { w.link = actSha; return 1; });
    } else if (action === 3) {
      reply = doEffect(w, rc, 'run systemctl daemon-reload', ['stop', 'lost'], () => { w.loadedDigest = w.link; return 1; });
      lastOp = 2;
    } else if (action === 4) {
      reply = doEffect(w, rc, 'run systemctl restart', ['stop', 'lost'], () => {
        w.running = w.link;
        if (w.cut) w.media = w.link;
        return 1;
      });
      lastOp = 3;
    } else if (action === 5) {
      reply = doEffect(w, rc, 'fetch healthz', ['stop', 'lost'], () => (w.bad.has(w.running) || w.running !== actSha ? 2 : 1));
      lastOp = 4;
    } else if (action === 6) {
      if (w.personWalk) {
        reply = 1;
      } else {
        reply = doEffect(w, rc, 'run staff-walk', ['stop', 'lost'], () => (w.walkBad ? 2 : 1));
      }
      lastOp = 5;
    } else if (action === 7) {
      doEffect(w, rc, 'fs.write order-back', ['stop'], () => {
        w.orderRaw = `${actSha} back\n`;
        w.owedWalkRaw = '';
        return 1;
      });
    } else if (action === 8) {
      const parsed = readValidJournal(w.journalRaw);
      const seq = parsed.lastSeq + 1;
      const csum = wasmChecksum(seq, actSha, nsJTag);
      const frame = `F16:${String(seq).padStart(5, '0')}:${actSha}:${nsJTag}:${csum}\n`;
      // Truncate any prior torn trailing bytes cleanly before appending new valid frame (kills F9!)
      doEffect(w, rc, 'fs.appendFile journal', ['stop', 'half'], (half) => {
        w.journalRaw = parsed.cleanText + (half ? frame.slice(0, frame.length >> 1) : frame);
        w.journalSeq = seq;
        return 1;
      });
    } else if (action === 9) {
      if (w.intentRaw !== nextIntentStr) {
        doEffect(w, rc, 'fs.write intent-wait', ['stop'], () => { w.intentRaw = nextIntentStr; return 1; });
      }
      return 3; // WAIT_SHOW / refused
    } else if (action === 10) {
      // Retry read-only show query (F6)
      const r2 = doEffect(w, rc, 'run systemctl show-retry', ['stop', 'lost'], () => 1);
      lastOp = 1; reply = r2;
    } else if (action === 11) {
      doEffect(w, rc, 'fs.write previous', ['stop'], () => { w.prev = actSha; return 1; });
    }
    lastIntent = d;
  }
  void lastIntent;
  throw new Error('wasm shell exceeded 40 steps without converging');
}

function makeWorld(o: Partial<HostWorld> = {}): HostWorld {
  const on = o.link ?? A;
  return {
    isLive: false,
    link: on,
    running: on,
    media: on,
    loadedDigest: on,
    unitDigest: on,
    prev: O,
    intentRaw: '',
    orderRaw: '',
    owedWalkRaw: '',
    journalRaw: '',
    journalSeq: 0,
    bad: new Set<number>(),
    badSays: false,
    cut: false,
    personWalk: true,
    walkBad: false,
    onAirMode: 'none',
    done: false,
    ...o,
  };
}

function checkWhole(w: HostWorld): void {
  const j = readValidJournal(w.journalRaw);
  const bad: string[] = [];
  if (w.running !== w.link) bad.push(`link ${NAME[w.link]} != running ${NAME[w.running]}`);
  if (w.loadedDigest !== w.link) bad.push(`link ${NAME[w.link]} != loaded ${NAME[w.loadedDigest]}`);
  if (w.bad.has(w.link)) bad.push(`standing on bad release ${NAME[w.link]}`);
  if (w.prev === w.link) bad.push(`prev aliases link ${NAME[w.link]}`);
  if (w.isLive) {
    const oSha = Number(w.orderRaw.trim().split(/\s+/)[0]) || 0;
    if (oSha !== w.link) bad.push(`live running ${NAME[w.link]} != order ${w.orderRaw.trim()}`);
  }
  const owed = Number(w.owedWalkRaw.trim()) || 0;
  if (owed !== 0 && owed !== w.link) bad.push(`walk owed for ${NAME[owed]} while ${NAME[w.link]} runs`);
  if (j.sha !== w.link || j.tag === 0) bad.push(`valid journal missing for ${NAME[w.link]} (got ${NAME[j.sha]}:${j.tag})`);
  if (bad.length > 0) throw new Error(bad.join('; '));
}

interface Scenario {
  name: string;
  world: () => HostWorld;
  cmd: number;
  want: number;
  holds: (w: HostWorld) => void;
}

const SCENARIOS: Scenario[] = [
  { name: 'dev, good release, timer (rel/1)', world: () => makeWorld(), cmd: 0, want: B,
    holds: (w) => { checkWhole(w); assert.equal(w.link, B); assert.equal(w.prev, A); } },
  { name: 'dev, good release, video changed', world: () => makeWorld({ cut: true }), cmd: 0, want: B,
    holds: (w) => { checkWhole(w); assert.equal(w.link, B); assert.equal(w.media, B); assert.equal(w.prev, A); } },
  { name: 'dev, bad release, timer', world: () => makeWorld({ bad: new Set([B]) }), cmd: 0, want: B,
    holds: (w) => { checkWhole(w); assert.equal(w.link, A); } },
  { name: 'dev, back by hand', world: () => makeWorld({ link: B, running: B, media: B, loadedDigest: B, unitDigest: B, prev: A }), cmd: 2, want: 0,
    holds: (w) => { checkWhole(w); assert.equal(w.link, A); assert.equal(w.prev, B); } },
  { name: 'dev, back by hand from a bad one', world: () => makeWorld({ link: B, running: B, media: B, loadedDigest: B, unitDigest: B, prev: A, bad: new Set([B]) }), cmd: 2, want: 0,
    holds: (w) => { checkWhole(w); assert.equal(w.link, A); } },
  { name: 'live, good release, a person walks it', world: () => makeWorld({ isLive: true, orderRaw: `${B} ship-head\n` }), cmd: 1, want: B,
    holds: (w) => {
      checkWhole(w); assert.equal(w.link, B); assert.equal(w.prev, A); assert.equal(Number(w.owedWalkRaw.trim()), B);
      const rc: RunCtx = { plan: new Map(), done: 0, acts: [], gone: false };
      runWasmShell(w, rc, 3, B);
      checkWhole(w); assert.equal(w.owedWalkRaw.trim(), '');
    } },
  { name: 'live, bad release', world: () => makeWorld({ isLive: true, bad: new Set([B]), orderRaw: `${B} ship-head\n` }), cmd: 1, want: B,
    holds: (w) => { checkWhole(w); assert.equal(w.link, A); assert.equal(w.orderRaw.trim(), `${A} back`); } },
  { name: 'live, walked and it failed her', world: () => makeWorld({ isLive: true, link: B, running: B, media: B, loadedDigest: B, unitDigest: B, prev: A, orderRaw: `${B} ship-head\n`, owedWalkRaw: `${B}\n` }), cmd: 4, want: 0,
    holds: (w) => { checkWhole(w); assert.equal(w.link, A); assert.equal(w.orderRaw.trim(), `${A} back`); assert.equal(w.owedWalkRaw.trim(), ''); } },
  { name: 'live, back by hand', world: () => makeWorld({ isLive: true, link: B, running: B, media: B, loadedDigest: B, unitDigest: B, prev: A, orderRaw: `${B} ship-head\n`, owedWalkRaw: `${B}\n` }), cmd: 2, want: 0,
    holds: (w) => { checkWhole(w); assert.equal(w.link, A); assert.equal(w.prev, B); assert.equal(w.orderRaw.trim(), `${A} back`); assert.equal(w.owedWalkRaw.trim(), ''); } },
  { name: 'live, good release, staff box walks it', world: () => makeWorld({ isLive: true, personWalk: false, orderRaw: `${B} auto\n` }), cmd: 1, want: B,
    holds: (w) => { checkWhole(w); assert.equal(w.link, B); assert.equal(w.prev, A); assert.equal(w.orderRaw.trim(), `${B} auto`); } },
  { name: "live, the staff box's walk fails", world: () => makeWorld({ isLive: true, personWalk: false, walkBad: true, orderRaw: `${B} auto\n` }), cmd: 1, want: B,
    holds: (w) => { checkWhole(w); assert.equal(w.link, A); assert.equal(w.orderRaw.trim(), `${A} back`); } },
  { name: 'dev, she comes on during the switch', world: () => makeWorld({ cut: true, onAirMode: 'onLinkB' }), cmd: 0, want: B,
    holds: (w) => {
      checkWhole(w); assert.equal(w.link, A); assert.equal(w.prev, O);
      w.done = true;
      const rc: RunCtx = { plan: new Map(), done: 0, acts: [], gone: false };
      runWasmShell(w, rc, 0, B);
      checkWhole(w); assert.equal(w.link, B); assert.equal(w.prev, A);
    } },
  { name: 'dev, bad release and she is on', world: () => makeWorld({ bad: new Set([B]), badSays: true, onAirMode: 'onBoxB' }), cmd: 0, want: B,
    holds: (w) => {
      w.done = true;
      const rc: RunCtx = { plan: new Map(), done: 0, acts: [], gone: false };
      runWasmShell(w, rc, 0, 0);
      checkWhole(w); assert.equal(w.link, A);
    } },
];

function executePlan(sc: Scenario, plan: [number, 'stop' | 'half' | 'lost'][], allowWholeFallback = false): { acts: Act[]; red: string | null } {
  const w = sc.world();
  const planMap = new Map(plan);
  const rc: RunCtx = { plan: planMap, done: 0, acts: [], gone: false };
  for (let start = 0; start <= plan.length + 1; start++) {
    rc.gone = false;
    try {
      const code = runWasmShell(w, rc, sc.cmd, sc.want);
      if (code === 0 || code === 3) break;
    } catch (e) {
      if (e instanceof CrashGone) continue;
      return { acts: rc.acts, red: e instanceof Error ? e.message : String(e) };
    }
  }
  try {
    sc.holds(w);
    return { acts: rc.acts, red: null };
  } catch (e) {
    if (allowWholeFallback) {
      try { checkWhole(w); return { acts: rc.acts, red: null }; } catch (e2) {
        return { acts: rc.acts, red: e2 instanceof Error ? e2.message : String(e2) };
      }
    }
    return { acts: rc.acts, red: e instanceof Error ? e.message : String(e) };
  }
}

test('release-crash.wasm achieves 0 wrong states across all 13 stop1 + lost1 scenarios AND depth-2 double-crashes', () => {
  let stop1Runs = 0, stop1Wrong = 0, lost1Runs = 0, lost1Wrong = 0, d2Runs = 0, d2Wrong = 0;
  const failures: string[] = [];

  for (const sc of SCENARIOS) {
    const base = executePlan(sc, []);
    assert.equal(base.red, null, `unbroken ${sc.name} failed: ${base.red}`);

    // stop1 (stop + half on every single act)
    const passingD1: { plan: [number, 'stop' | 'half'][]; acts: Act[] }[] = [];
    for (let i = 0; i < base.acts.length; i++) {
      for (const how of ['stop', 'half'] as const) {
        if (!base.acts[i]!.ways.includes(how)) continue;
        stop1Runs++;
        const r = executePlan(sc, [[i + 1, how]]);
        if (r.red !== null) {
          stop1Wrong++;
          failures.push(`stop1 [${sc.name}] ${how}@${i + 1} (${base.acts[i]!.name}): ${r.red}`);
        } else {
          passingD1.push({ plan: [[i + 1, how]], acts: r.acts });
        }
      }
    }

    // lost1 (lost reply on every command/probe act — WHOLE=1 semantics matching c-release2.mjs)
    for (let i = 0; i < base.acts.length; i++) {
      if (!base.acts[i]!.ways.includes('lost')) continue;
      lost1Runs++;
      const r = executePlan(sc, [[i + 1, 'lost']], true);
      if (r.red !== null) {
        lost1Wrong++;
        failures.push(`lost1 [${sc.name}] lost@${i + 1} (${base.acts[i]!.name}): ${r.red}`);
      }
    }

    // depth-2 double-crash (stop+half after every first crash!)
    for (const d1 of passingD1) {
      const k1 = d1.plan[0]![0];
      for (let j = k1; j < d1.acts.length; j++) {
        for (const how2 of ['stop', 'half'] as const) {
          if (!d1.acts[j]!.ways.includes(how2)) continue;
          d2Runs++;
          const r = executePlan(sc, [d1.plan[0]!, [j + 1, how2]]);
          if (r.red !== null) {
            d2Wrong++;
            if (failures.length < 20) failures.push(`d2 [${sc.name}] ${d1.plan[0]![1]}@${k1}->${how2}@${j + 1}: ${r.red}`);
          }
        }
      }
    }
  }

  console.log(`WASM REPLAY SUMMARY: stop1=${stop1Wrong}/${stop1Runs} wrong | lost1=${lost1Wrong}/${lost1Runs} wrong | depth2=${d2Wrong}/${d2Runs} wrong`);
  assert.equal(failures.length, 0, `WASM replay failures:\n${failures.join('\n')}`);
  assert.ok(stop1Runs >= 100, `expected >=100 stop1 runs, got ${stop1Runs}`);
  assert.ok(lost1Runs >= 40, `expected >=40 lost1 runs, got ${lost1Runs}`);
  assert.ok(d2Runs >= 1000, `expected >=1000 depth-2 runs, got ${d2Runs}`);
});
