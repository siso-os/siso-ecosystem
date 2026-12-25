// Raw Chrome DevTools Protocol client: launches headless Chrome with a throwaway profile, reads
// DevToolsActivePort, and speaks CDP over Node's built-in WebSocket. No npm packages.
// Network walls: every non-loopback request goes to a dead proxy (127.0.0.1:9); background networking,
// sync, component updates and field trials are off.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CANDIDATES = [
  process.env["CHROME_PATH"] ?? "",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

export function findChrome(): string {
  const found = CANDIDATES.find((path) => path && existsSync(path));
  if (!found) throw new Error("CHROME_NOT_FOUND: set CHROME_PATH");
  return found;
}

export const CHROME_FLAGS = [
  "--headless=new", "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check",
  "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-domain-reliability",
  "--disable-client-side-phishing-detection", "--disable-default-apps", "--disable-extensions", "--metrics-recording-only",
  "--no-pings", "--disable-breakpad", "--disable-crash-reporter", "--disable-field-trial-config",
  "--disable-features=Translate,OptimizationHints,MediaRouter,AutofillServerCommunication,CertificateTransparencyComponentUpdater," +
    "InterestFeedContentSuggestions",
  "--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=<-loopback>;127.0.0.1;localhost",
  "--hide-scrollbars", "--force-color-profile=srgb", "--font-render-hinting=none", "--disable-gpu", "--mute-audio",
  "--password-store=basic", "--use-mock-keychain",
];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type Incoming = { id?: number; result?: unknown; error?: { message: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
function readMessage(raw: Record<string, unknown>): Incoming {
  const { id, result, error, method, params, sessionId } = raw;
  return {
    ...(typeof id === "number" ? { id } : {}),
    result,
    ...(isRecord(error) ? { error: { message: typeof error["message"] === "string" ? error["message"] : "error" } } : {}),
    ...(typeof method === "string" ? { method } : {}),
    ...(isRecord(params) ? { params } : {}),
    ...(typeof sessionId === "string" ? { sessionId } : {}),
  };
}
const isNotFound = (error: unknown): boolean => isRecord(error) && error["code"] === "ENOENT";

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; method: string };
export type CdpEvent = { method: string; params: Record<string, unknown>; sessionId?: string };

export class Cdp {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(event: CdpEvent) => void>();
  private readonly socket: WebSocket;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener("message", (message: MessageEvent) => {
      const raw: unknown = JSON.parse(String(message.data));
      if (!isRecord(raw)) return;
      const data = readMessage(raw);
      if (data.id !== undefined) {
        const waiting = this.pending.get(data.id);
        if (!waiting) return;
        this.pending.delete(data.id);
        if (data.error) waiting.reject(new Error(`${waiting.method}: ${data.error.message}`));
        else waiting.resolve(data.result);
      } else if (data.method) {
        const event: CdpEvent = { method: data.method, params: data.params ?? {}, ...(data.sessionId ? { sessionId: data.sessionId } : {}) };
        for (const listener of this.listeners) listener(event);
      }
    });
    socket.addEventListener("close", () => {
      for (const waiting of this.pending.values()) waiting.reject(new Error("CDP_CLOSED"));
      this.pending.clear();
    });
  }

  static async connect(url: string): Promise<Cdp> {
    const socket = new WebSocket(url);
    await new Promise<void>((done, fail) => {
      socket.addEventListener("open", () => done(), { once: true });
      socket.addEventListener("error", () => fail(new Error("CDP_CONNECT_FAILED")), { once: true });
    });
    return new Cdp(socket);
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP_TIMEOUT: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (value) => { clearTimeout(timer); resolve(value as T); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  on(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Resolves with the first matching event, or rejects after `timeoutMs`. */
  waitFor(method: string, sessionId: string | undefined, timeoutMs = 30_000): Promise<CdpEvent> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error(`CDP_EVENT_TIMEOUT: ${method}`)); }, timeoutMs);
      const off = this.on((event) => {
        if (event.method === method && (sessionId === undefined || event.sessionId === sessionId)) {
          clearTimeout(timer);
          off();
          resolve(event);
        }
      });
    });
  }

  close(): void {
    this.socket.close();
  }
}

export type Browser = { cdp: Cdp; process: ChildProcess; version: string; close: () => Promise<void> };

export async function launchChrome(options: { chromePath?: string; timeoutMs?: number } = {}): Promise<Browser> {
  const profile = await mkdtemp(join(tmpdir(), "siso-crucible-chrome-"));
  const child = spawn(options.chromePath ?? findChrome(), [...CHROME_FLAGS, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
  const deadline = Date.now() + (options.timeoutMs ?? 20_000);
  let port = "";
  let path = "";
  while (Date.now() < deadline) {
    const text = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch((error: unknown) => {
      if (isNotFound(error)) return "";
      throw error;
    });
    const [first, second] = text.split("\n");
    if (first && second) { port = first.trim(); path = second.trim(); break; }
    if (child.exitCode !== null) throw new Error(`CHROME_EXITED: ${child.exitCode}`);
    await new Promise((done) => { setTimeout(done, 50); });
  }
  if (!port) { child.kill("SIGKILL"); throw new Error("CHROME_NO_DEBUG_PORT"); }
  const cdp = await Cdp.connect(`ws://127.0.0.1:${port}${path}`);
  const version = (await cdp.send<{ product: string }>("Browser.getVersion")).product;
  return {
    cdp, process: child, version,
    async close() {
      // Chrome may drop the socket before it answers Browser.close; the exit wait below is the real check.
      await cdp.send("Browser.close").catch((error: unknown) => { process.stderr.write(`crucible: Browser.close: ${String(error)}\n`); });
      cdp.close();
      await new Promise<void>((done) => {
        if (child.exitCode !== null) { done(); return; }
        const timer = setTimeout(() => { child.kill("SIGKILL"); done(); }, 5_000);
        child.once("exit", () => { clearTimeout(timer); done(); });
      });
      await rm(profile, { recursive: true, force: true });
    },
  };
}
