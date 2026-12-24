// A small site of real programs: two versions, a front door that sends visitors to one of them, background work, and an undo
// that lives in a program of its own. All it knows is in one folder, so any program can pick the move up where another left it.
//   node site.ts serve|work <folder> <version>    front|undo <folder>    move <folder> <call to be killed after>
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { RequestListener, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { back, forward } from '../index.ts';
import type { Moves, World } from '../index.ts';

/** A real move gives the undo longer than the move can take. This one also acts the moment the mover is dead. */
const UNDO_MS = 60_000;
const read = (dir: string, name: string): string => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');
/** Whole or not at all: a reader never finds half a file. */
const write = (dir: string, name: string, text: string): void => {
  const part = join(dir, `${name}.${process.pid}`);
  writeFileSync(part, text);
  renameSync(part, join(dir, name));
};
const alive = (pid: number): boolean => { if (pid <= 0) return false; try { return process.kill(pid, 0); } catch { return false; } };
const pidOf = (dir: string, what: string): number => Number(read(dir, `${what}.pid`));

async function launch(dir: string, what: string, args: readonly string[]): Promise<void> {
  if (alive(pidOf(dir, what))) return;
  // `detached`: it is nobody's child when the mover dies. Its first words say that it is ready.
  const child = spawn(process.execPath, [import.meta.filename, ...args], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  write(dir, `${what}.pid`, String(child.pid ?? 0));
  const [said] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => [''])]);
  child.stdout.destroy();
  child.unref();
  if (String(said).trim() !== 'ready') throw new Error(`${what} did not start`);
}
async function end(dir: string, what: string): Promise<void> {
  const pid = pidOf(dir, what);
  if (alive(pid)) process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 1_000 && alive(pid); i++) await wait(10);
  if (alive(pid)) throw new Error(`${what} does not stop`);
}
async function get(dir: string, who: string, path = ''): Promise<string> {
  try {
    const r = await fetch(`http://127.0.0.1:${read(dir, `${who}.port`)}/${path}`, { signal: AbortSignal.timeout(2_000) });
    return r.ok ? await r.text() : '';
  } catch { return ''; }
}

function movesOf(dir: string): Moves {
  return {
    check: () => Promise.resolve(existsSync(dir) ? null : 'the site has no folder'),
    save: () => { write(dir, 'backup', read(dir, 'saved')); return Promise.resolve(); },
    arm: async () => { write(dir, 'armed', String(process.pid)); await launch(dir, 'undo', ['undo', dir]); },
    disarm: async () => { rmSync(join(dir, 'armed'), { force: true }); if (pidOf(dir, 'undo') !== process.pid) await end(dir, 'undo'); },
    start: (v) => launch(dir, `serve-${v}`, ['serve', dir, v]),
    stop: (v) => end(dir, `serve-${v}`),
    startWork: (v) => launch(dir, `work-${v}`, ['work', dir, v]),
    stopWork: (v) => end(dir, `work-${v}`),
    point: (v) => { write(dir, 'to', v); return Promise.resolve(); },
    ask: async (v, where) => {
      if (where === 'work') return alive(pidOf(dir, `work-${v}`)) ? null : `the ${v} one does no work`;
      const said = await get(dir, where === 'public' ? 'front' : `serve-${v}`);
      return said === v ? null : `${where}: wanted ${v}, got ${said === '' ? 'no answer' : said}`;
    },
  };
}

function listen(dir: string, name: string, answer: RequestListener): void {
  const server = createServer(answer).listen(0, '127.0.0.1', () => {
    const at = server.address();
    write(dir, `${name}.port`, String(typeof at === 'object' && at !== null ? at.port : 0));
    process.stdout.write('ready\n');
  });
  // The last visitors are answered before it goes.
  process.on('SIGTERM', () => { server.close(() => { process.exit(0); }); server.closeIdleConnections(); });
}

const PROGRAMS: Readonly<Record<string, (dir: string, arg: string) => void>> = {
  serve(dir, version) {
    listen(dir, `serve-${version}`, (req, res) => {
      if (req.url !== '/') appendFileSync(join(dir, 'saved'), `${req.url ?? ''}\n`);
      res.end(version);
    });
  },
  front(dir) {
    const pass = async (path: string, res: ServerResponse): Promise<void> => {
      const said = await get(dir, `serve-${read(dir, 'to')}`, path);
      res.writeHead(said === '' ? 502 : 200).end(said);
    };
    listen(dir, 'front', (req, res) => { void pass((req.url ?? '/').slice(1), res); });
  },
  work(dir, version) {
    if (alive(pidOf(dir, `work-${version === 'old' ? 'new' : 'old'}`))) appendFileSync(join(dir, 'two-at-work'), version);
    setInterval(() => undefined, 60_000);
    process.on('SIGTERM', () => { process.exit(0); });
    process.stdout.write('ready\n');
  },
  undo(dir) {
    const mover = Number(read(dir, 'armed')), until = performance.now() + UNDO_MS;
    let due = false;
    process.on('SIGUSR1', () => { due = true; });
    const undo = async (): Promise<void> => { write(dir, 'undone', (await back(movesOf(dir), 'the mover is gone')).at); };
    const look = setInterval(() => {
      if (!due && alive(mover) && performance.now() < until) return;
      clearInterval(look);
      if (existsSync(join(dir, 'armed'))) void undo();
    }, 50);
    process.stdout.write('ready\n');
  },
  move(dir, last) {
    let calls = 0;
    const slow = new Proxy(movesOf(dir), { get: (moves, key: keyof Moves) => async (...a: never[]) => {
      const done = await (moves[key] as (...b: never[]) => Promise<unknown>)(...a);
      if (++calls !== Number(last)) return done;
      process.stdout.write(`did ${key} ${a.join(' ')}\n`);
      setInterval(() => undefined, 60_000);
      return new Promise(() => {});
    } });
    void forward(slow);
  },
};

/** The site with its old version serving, and one visitor who comes back at once every time and saves something each visit. */
export async function realSite(): Promise<World & { readonly dir: string }> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cutover-'))), moves = movesOf(dir);
  write(dir, 'to', 'old');
  await Promise.all([launch(dir, 'front', ['front', dir]), moves.start('old'), moves.startWork('old')]);
  const visits = { open: true };
  let longest = 0, last = performance.now();
  const kept: string[] = [];
  const visitor = (async (): Promise<void> => {
    for (let n = 1; visits.open; n++) {
      if (await get(dir, 'front', `item-${n}`) === '') { await wait(5); continue; }
      kept.push(`/item-${n}`);
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }
  })();
  return {
    dir, moves,
    async undoComes() {
      if (!existsSync(join(dir, 'armed'))) return;
      const pid = pidOf(dir, 'undo');
      if (alive(pid)) process.kill(pid, 'SIGUSR1');
      for (let i = 0; i < 1_000 && read(dir, 'undone') === ''; i++) await wait(10);
    },
    async standing() {
      const said = await get(dir, 'front'), saved = new Set(read(dir, 'saved').split('\n')), versions = ['old', 'new'] as const;
      return {
        serving: versions.find((v) => v === said) ?? null, working: versions.filter((v) => alive(pidOf(dir, `work-${v}`))),
        mostWorking: read(dir, 'two-at-work') === '' ? 1 : 2, longestGapMs: longest, lost: kept.filter((item) => !saved.has(item)).length,
      };
    },
    async close() {
      visits.open = false;
      await visitor;
      for (const what of ['undo', 'work-old', 'work-new', 'serve-old', 'serve-new', 'front']) await end(dir, what);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

if (import.meta.main) PROGRAMS[process.argv[2] ?? '']?.(process.argv[3] ?? '', process.argv[4] ?? '');
