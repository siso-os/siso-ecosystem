// Deterministic CLI and loopback RFC-6455 CDP tests for packs/ui-bank/bin/*.ts (no Chrome, no sleeps).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Cdp, CHROME_FLAGS } from "../bin/cdp.ts";
import type { Browser } from "../bin/cdp.ts";
import { describeReport, readGenome } from "../bin/genome.ts";
import { checkRepo } from "../bin/laws.ts";
import { checkControls, listHtml, parseCrucibleArgs, runPage, serveDir } from "../bin/run-crucible.ts";
import { makeDeps } from "../bin/siso-ui-bank-mcp.ts";
import { buildReceipt, judge, VIEWPORTS } from "../packages/crucible/index.ts";
import type { PageRun } from "../packages/crucible/index.ts";
import { checkGenome } from "../packages/genome/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const ONE_BY_ONE_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function wsFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  const head = Buffer.alloc(4);
  head[0] = 0x81;
  head[1] = 126;
  head.writeUInt16BE(payload.length, 2);
  return Buffer.concat([head, payload]);
}

function readWsFrames(buf: Buffer): { frames: string[]; closed: boolean; rest: Buffer } {
  const frames: string[] = [];
  let closed = false;
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const first = buf[offset] ?? 0;
    const second = buf[offset + 1] ?? 0;
    const masked = (second & 0x80) !== 0;
    let len = second & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buf.length) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buf.length) break;
      len = Number(buf.readBigUInt64BE(pos));
      pos += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + len > buf.length) break;
    const data = Buffer.alloc(len);
    for (let i = 0; i < len; i += 1) {
      const b = buf[pos + maskLen + i] ?? 0;
      const m = masked ? (buf[pos + (i % 4)] ?? 0) : 0;
      data[i] = b ^ m;
    }
    offset = pos + maskLen + len;
    const op = first & 0x0f;
    if (op === 0x01) frames.push(data.toString("utf8"));
    else if (op === 0x08) closed = true;
  }
  return { frames, closed, rest: buf.subarray(offset) };
}

// RFC 6455 §4.2.2 Sec-WebSocket-Accept handshake digest (protocol-mandated; not used for security).
function rfc6455Accept(key: string): string {
  const bytes = Buffer.from(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`, "utf8");
  const bitLen = bytes.length * 8;
  const padLen = ((56 - ((bytes.length + 1) % 64)) + 64) % 64;
  const msg = Buffer.alloc(bytes.length + 1 + padLen + 8);
  bytes.copy(msg);
  msg[bytes.length] = 0x80;
  msg.writeUInt32BE(Math.floor(bitLen / 0x100000000), msg.length - 8);
  msg.writeUInt32BE(bitLen >>> 0, msg.length - 4);
  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  const w = new Int32Array(80);
  const rotl = (v: number, n: number): number => (v << n) | (v >>> (32 - n));
  for (let off = 0; off < msg.length; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = msg.readInt32BE(off + i * 4);
    for (let i = 16; i < 80; i += 1) w[i] = rotl((w[i - 3] ?? 0) ^ (w[i - 8] ?? 0) ^ (w[i - 14] ?? 0) ^ (w[i - 16] ?? 0), 1);
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i += 1) {
      const f = i < 20 ? ((b & c) | (~b & d)) : i < 40 ? (b ^ c ^ d) : i < 60 ? ((b & c) | (b & d) | (c & d)) : (b ^ c ^ d);
      const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? -0x70e44324 : -0x359d3e2a;
      const t = (rotl(a, 5) + f + e + k + (w[i] ?? 0)) | 0;
      e = d; d = c; c = rotl(b, 30); b = a; a = t;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
  }
  const out = Buffer.alloc(20);
  out.writeInt32BE(h0, 0); out.writeInt32BE(h1, 4); out.writeInt32BE(h2, 8); out.writeInt32BE(h3, 12); out.writeInt32BE(h4, 16);
  return out.toString("base64");
}

type MockCdpReply = (msg: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string }, send: (obj: unknown) => void) => void;

async function startMockWs(onMsg: MockCdpReply): Promise<{ url: string; close: () => Promise<void> }> {
  const sockets = new Set<Duplex>();
  const server = createServer((_req, res) => { res.writeHead(426).end(); });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
    sockets.add(socket);
    const key = req.headers["sec-websocket-key"];
    const accept = rfc6455Accept(typeof key === "string" ? key : "");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const send = (obj: unknown): void => { socket.write(wsFrame(JSON.stringify(obj))); };
    let pending: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      const parsed = readWsFrames(pending);
      pending = parsed.rest;
      for (const raw of parsed.frames) {
        const msg: unknown = JSON.parse(raw);
        if (typeof msg === "object" && msg !== null) {
          onMsg(msg, send);
        }
      }
      if (parsed.closed) socket.end(Buffer.from([0x88, 0x00]));
    });
    socket.on("close", () => { sockets.delete(socket); });
  });
  await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
  const addr = server.address();
  assert.ok(addr !== null && typeof addr !== "string");
  return {
    url: `ws://127.0.0.1:${addr.port}/devtools/browser/test`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((done) => { server.close(() => done()); });
    },
  };
}

function runNode(scriptRel: string, args: readonly string[], envExtra: Readonly<Record<string, string>> = {}): { code: number; stdout: string;
  stderr: string } {
  const script = join(ROOT, scriptRel);
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...envExtra },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

test("Cdp client speaks JSON-RPC, filters events by sessionId, rejects errors and cleans up on close", async () => {
  assert.equal(sha(CHROME_FLAGS.join("\n")), "02d2c0de21d198b66255ef7e50a15af09de986a017d87ff74537c889c7e10498");
  const seen: { method?: string; sessionId?: string; params?: Record<string, unknown> }[] = [];
  const ws = await startMockWs((msg, send) => {
    seen.push(msg);
    if (msg.method === "Test.ok") {
      send({ method: "Test.ev", sessionId: "wrong", params: { n: 0 } });
      send({ method: "Test.ev", sessionId: msg.sessionId, params: { n: 7 } });
      send({ id: msg.id, result: { echoed: msg.params } });
    } else if (msg.method === "Test.err") {
      send({ id: msg.id, error: { message: "bad call" } });
    }
  });
  try {
    const cdp = await Cdp.connect(ws.url);
    const waiting = cdp.waitFor("Test.ev", "sess-1", 5_000);
    const res = await cdp.send<{ echoed: Record<string, unknown> }>("Test.ok", { a: 1 }, "sess-1");
    assert.deepEqual(res.echoed, { a: 1 });
    assert.equal(seen[0]?.sessionId, "sess-1");
    const ev = await waiting;
    assert.deepEqual(ev.params, { n: 7 });
    await assert.rejects(() => cdp.send("Test.err"), /Test\.err: bad call/);
    const dropped = cdp.send("Test.hang");
    cdp.close();
    await assert.rejects(() => dropped, /CDP_CLOSED/);
  } finally {
    await ws.close();
  }
});

test("runPage, listHtml, serveDir, checkControls and run-crucible --verify work deterministically without Chrome", async () => {
  const dir = mkdtempSync(join(tmpdir(), "siso-ui-cli-"));
  const pagesDir = join(dir, "pages");
  const outDir = join(dir, "out");
  mkdirSync(join(pagesDir, "sub"), { recursive: true });
  mkdirSync(join(pagesDir, ".hidden"), { recursive: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(pagesDir, "b.html"), "<!doctype html><title>B</title>");
  writeFileSync(join(pagesDir, "a.html"), "<!doctype html><title>A</title>");
  writeFileSync(join(pagesDir, "sub", "c.html"), "<!doctype html><title>C</title>");
  writeFileSync(join(pagesDir, ".hidden", "skip.html"), "<!doctype html>");

  const listed = await listHtml(pagesDir);
  assert.deepEqual(listed, ["a.html", "b.html", "sub/c.html"]);

  const srv = await serveDir(pagesDir);
  const ws = await startMockWs((msg, send) => {
    const id = msg.id;
    if (msg.method === "Target.createBrowserContext") return send({ id, result: { browserContextId: "ctx-1" } });
    if (msg.method === "Target.createTarget") return send({ id, result: { targetId: "tgt-1" } });
    if (msg.method === "Target.attachToTarget") return send({ id, result: { sessionId: "s-1" } });
    if (msg.method === "Page.navigate") {
      send({ id, result: {} });
      send({ method: "Page.loadEventFired", sessionId: "s-1", params: {} });
      return;
    }
    if (msg.method === "Runtime.evaluate") {
      const expr = typeof msg.params?.["expression"] === "string" ? msg.params["expression"] : "";
      if (expr.includes("brokenImageItems")) {
        return send({ id, result: { result: { value: {
          scrollWidth: 390, innerWidth: 390, viewportWidth: 390, interactiveCount: 1, brokenImages: 0, brokenImageItems: [],
          clipped: [], contrast: [], fcp: 12, load: 20, verticalRails: 1, inkRatio: 0, quadrantBalance: 1, apcaFailures: 0,
          tabularFailures: 0, copyFailures: 0, apca: [], tabular: [], copy: [],
        } } } });
      }
      if (expr.includes("salient")) {
        return send({ id, result: { result: { value: { width: 390, height: 844, targets: [], blocks: [], rails: [], salient: [] } } } });
      }
      if (expr.includes("getAttribute('data-crucible-i')")) return send({ id, result: { result: { value: "0" } } });
      return send({ id, result: { result: { value: true } } });
    }
    if (msg.method === "Accessibility.getFullAXTree") return send({ id, result: { nodes: [] } });
    if (msg.method === "Page.captureScreenshot") return send({ id, result: { data: ONE_BY_ONE_PNG_B64 } });
    send({ id, result: {} });
  });
  try {
    const cdp = await Cdp.connect(ws.url);
    const fakeBrowser = { cdp, process: {} as Browser["process"], version: "Chrome/mock", close: async () => { cdp.close(); } };
    const vp = VIEWPORTS[0];
    assert.ok(vp !== undefined);
    const run = await runPage(fakeBrowser, srv.origin, "a.html", vp, outDir, "light");
    assert.equal(run.evidence.loadError, null);
    assert.equal(run.metrics.contrastFailures, 0);
    assert.equal(run.metrics.keyboardReachableCount, 1);
    assert.ok(run.screenshot !== null && run.screenshot.bytes > 0);
    cdp.close();

    const brokenZero: PageRun = {
      page: "broken.html",
      viewport: "390",
      theme: "light",
      metrics: { brokenImages: 0, consoleErrors: 1, pageErrors: 1, horizontalOverflowPx: 10, clippedInteractiveCount: 1, ariaMissingLabels: 1,
        contrastFailures: 1, interactiveCount: 1, keyboardReachableCount: 1, renderMs: 5 },
      evidence: { brokenImages: [], consoleErrors: ["e"], pageErrors: ["p"], clipped: ["inside visually-hidden", "clipped by box"],
        ariaMissing: ["a"], contrast: ["c"], loadError: null },
      screenshot: { file: "x.png", sha256: "0".repeat(64), bytes: 1 },
    };
    assert.ok(checkControls([judge(brokenZero)]).some((p) => p.includes("brokenImages")));
    assert.deepEqual(parseCrucibleArgs(["--themes", "light,dark", "--viewports", "390"]).themes, ["light", "dark"]);

    const receipt = buildReceipt([judge(run)], "Chrome/mock", "2026-12-25T00:00:00Z");
    const receiptFile = join(dir, "receipt.json");
    writeFileSync(receiptFile, JSON.stringify(receipt, null, 2));
    assert.equal(runNode("bin/run-crucible.ts", ["--verify", receiptFile]).code, 0);
    assert.equal(runNode("bin/run-crucible.ts", ["--verify"]).code, 2);
    assert.equal(runNode("bin/run-crucible.ts", ["--verify", receiptFile, "extra"]).code, 2);
    const needKey = runNode("bin/run-crucible.ts", ["--require-hmac"], { SISO_CRUCIBLE_KEY: "" });
    assert.equal(needKey.code, 2);
    assert.match(needKey.stderr, /--require-hmac needs \$SISO_CRUCIBLE_KEY/);
  } finally {
    await ws.close();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bin CLIs: ui-dna-extract, ui-hub-looks, ui-tournament, siso-ui-gate, laws, genome and mcp", () => {
  const dir = mkdtempSync(join(tmpdir(), "siso-ui-bins-"));
  try {
    const sampleFile = join(dir, "samples.json");
    writeFileSync(sampleFile, JSON.stringify([
      { tag: "body", area: 900_000, style: { color: "#111111", backgroundColor: "#ffffff", fontSize: "16px", fontFamily: "Inter" } },
      { tag: "button", height: 40, borderRadius: "8px", style: { backgroundColor: "#1d4ed8", color: "#ffffff" } },
    ]));
    const extracted = runNode("bin/ui-dna-extract.ts", [sampleFile]);
    assert.equal(extracted.code, 0);
    assert.ok(extracted.stdout.includes('"polarity": "light"'));
    assert.notEqual(runNode("bin/ui-dna-extract.ts", []).code, 0);

    const badLooks = join(dir, "bad-looks.json");
    writeFileSync(badLooks, "{}");
    const looksRun = runNode("bin/ui-hub-looks.ts", [badLooks]);
    assert.notEqual(looksRun.code, 0);

    const tourApp = join(dir, "tour-app");
    mkdirSync(tourApp, { recursive: true });
    writeFileSync(join(tourApp, "edg.json"), readFileSync(join(ROOT, "examples/agency-ops/edg.json"), "utf8"));
    writeFileSync(join(tourApp, "brand.json"), JSON.stringify({ preset: "signal-commerce" }));
    const badVotes = join(dir, "votes.json");
    writeFileSync(badVotes, "{}");
    const tourBad = runNode("bin/ui-tournament.ts", [tourApp, join(ROOT, "examples/agency-ops/screens/engagements.spec.json"), badVotes]);
    assert.notEqual(tourBad.code, 0);
    assert.match(tourBad.stderr, /Expected an array of rounds/);

    const selfTest = runNode("bin/siso-ui-gate.ts", ["--self-test"]);
    assert.equal(selfTest.code, 0);
    assert.equal((JSON.parse(selfTest.stdout) as { ok?: unknown }).ok, true);
    const signedFixture = join(ROOT, "packages/gate/fixtures/clean-signed-exception.tsx.txt");
    const tsxCopy = join(dir, "signed.tsx");
    writeFileSync(tsxCopy, readFileSync(signedFixture, "utf8"));
    const dryRoot = join(dir, "dry");
    assert.equal(runNode("bin/siso-ui-gate.ts", [tsxCopy, "--dry-run", "--emit-gaps", dryRoot]).code, 0);
    assert.equal(existsSync(join(dryRoot, ".siso", "ui-bank-gaps.jsonl")), false);
    const liveRoot = join(dir, "live");
    assert.equal(runNode("bin/siso-ui-gate.ts", [tsxCopy, "--emit-gaps", liveRoot]).code, 0);
    assert.equal(existsSync(join(liveRoot, ".siso", "ui-bank-gaps.jsonl")), true);
    const badGate = runNode("bin/siso-ui-gate.ts", [join(dir, "does-not-exist.tsx")]);
    assert.equal(badGate.code, 2);
    assert.match(badGate.stderr, /siso-ui-gate:/);

    const depRepo = join(dir, "dep-repo");
    mkdirSync(depRepo, { recursive: true });
    writeFileSync(join(depRepo, "AGENTS.md"), "# tiny\n");
    writeFileSync(join(depRepo, "package.json"), JSON.stringify({ name: "bad", dependencies: { "left-pad": "1.0.0" } }));
    const depFindings = checkRepo(depRepo);
    assert.ok(depFindings.some((f) => f.law === "no-runtime-deps" && f.issue === "runtime dependencies are banned"));

    const agDir = join(ROOT, "examples/agency-ops");
    const desc = describeReport(agDir, checkGenome(readGenome(agDir)));
    assert.match(desc, /engagements\s+record-table/);
    const badGenome = runNode("bin/genome.ts", ["unknown-cmd"]);
    assert.equal(badGenome.code, 2);
    assert.match(badGenome.stderr, /usage: node bin\/genome\.ts/);

    const prevKey = process.env["SISO_UI_BANK_SEAL_KEY"];
    try {
      process.env["SISO_UI_BANK_SEAL_KEY"] = "test-seal-secret";
      assert.equal(makeDeps(dir).sealKey, "test-seal-secret");
      delete process.env["SISO_UI_BANK_SEAL_KEY"];
      assert.equal(makeDeps(dir).sealKey, undefined);
    } finally {
      if (prevKey === undefined) delete process.env["SISO_UI_BANK_SEAL_KEY"];
      else process.env["SISO_UI_BANK_SEAL_KEY"] = prevKey;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
