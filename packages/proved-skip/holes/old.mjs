// The rule as it was before the holes were closed, to show that each planted case was one. Only on this branch.
import { createHash } from 'node:crypto'; import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, existsSync } from 'node:fs'; import { availableParallelism, hostname, machine, networkInterfaces, release, totalmem, type as ostype, version } from 'node:os'; import { dirname, resolve } from 'node:path';
const H = '/nowhere', W = process.cwd(), sha = (b) => createHash('sha256').update(b).digest('hex');
const under = (p, d) => p === d || p.startsWith(d.endsWith('/') ? d : d + '/');
// What this very run is, or a well without a state. Listed here and nowhere else: these are ASSUMED not to matter.
export const ASSUMED = [/^\/proc\/\d+(\/|$)/, /^\/proc\/(thread-self|self)(\/|$)/, /^\/dev\/(null|zero|full|u?random|tty|ptmx|pts(\/.*)?|fd(\/.*)?|std(in|out|err)|shm)$/];
/** A trace -> { inputs: [kind, path][], lost: why it may never be kept, notes }. */
export function readTrace(text) { const cc = `${H}/cc`, sealed = false;
  const own = new Set(), inputs = new Map(), lost = new Set(), assumed = new Set(), facts = new Set(), opened = new Set(), wrote = new Set(), moved = [];
  const mine = (p) => { for (let d = p; d !== '/' && d !== '.'; d = dirname(d)) if (own.has(d)) return true; return false; };
  const ports = new Set(), opens = {}, others = new Set();
  for (const line of text.split('\n')) {
    const [k, st, raw] = line.split('\t'); if (raw === undefined) continue;
    if (k === 'U') continue;
    if (k === 'C') { opens[raw] = (opens[raw] ?? 0) + 1; continue; }
    if (k === 'G') { others.add(raw); continue; }
    if (k === '!') { lost.add(raw); continue; }
    if (k === 'H') { facts.add(raw); inputs.set(`H\t${raw}`, ['H', raw, '']); continue; }
    // Sealed, no server but the test's own can answer, /run is as empty as /tmp, and the process list holds only this run.
    if (sealed && (k === 'N' || k === 'B' || k === 'P' || k === 'K' || under(raw, '/run') || (k === 'D' && resolve(raw) === '/proc'))) continue;
    if (k === 'N') { lost.add(`another machine: ${raw}`); continue; }
    if (k === 'B') { ports.add(raw); continue; }
    if (k === 'P') { if (!ports.has(raw)) ports.add(`?${raw}`); continue; }
    const p = resolve(raw);
    if (under(p, cc)) { assumed.add('compile cache'); continue; }
    if (ASSUMED.some((r) => r.test(p))) { assumed.add(p.replace(/\d+/g, 'N')); continue; }
    if (under(p, '/tmp')) { if (p !== '/tmp') own.add(p); continue; } // /tmp is made empty for each run: nothing there is from outside
    if (mine(p)) continue;
    if (k === 'W') {
      if (st === '-') { inputs.set(`A\t${p}`, ['A', p, st]); own.add(p); } else wrote.add(p); // it was absent: that is an input
      continue;
    }
    if (k === 'K') { if (st !== '-') lost.add(`a server not its own: ${p}`); else inputs.set(`A\t${p}`, ['A', p, st]); continue; }
    if (!inputs.has(`${k}\t${p}`)) inputs.set(`${k}\t${p}`, [k, p, st]);
  }
  // Its own server on its own port still needs the machine's loopback to be up. Missed at first: 'the network is gone' then gave two wrong skips.
  if (ports.size) inputs.set('H\tloopback', ['H', 'loopback', '']);
  // A port it asked before anything here opened it. Port 0 means the kernel chose, so then any port may be its own.
  for (const p of ports) if (p[0] === '?' && !ports.has('0') && !ports.has(p.slice(1))) lost.add(`a server not its own: port ${p.slice(1)}`);
  return { inputs: [...inputs.values()], lost: [...lost], assumed: [...assumed], facts: [...facts], wrote: [...wrote], own: own.size, opens, others: [...others] };
}
const memo = new Map();
function bytes(p, st) { // files outside the tree are big (node) and seldom move: remember them by stamp within one process
  if (under(p, W)) return sha(readFileSync(p));
  const key = `${p} ${st.size} ${st.mtimeMs} ${st.ctimeMs} ${st.ino}`; let v = memo.get(key); if (!v) memo.set(key, v = sha(readFileSync(p))); return v;
}
const type = (s) => s.isFile() ? 'f' : s.isDirectory() ? 'd' : s.isSymbolicLink() ? 'l' : 'o';
const real = (p) => { try { const r = realpathSync(p); return r === p ? '' : `>${r}`; } catch { return '>?'; } };
/** What the call could have learned, now. A: is it there, may I. S: also size. L: the link itself. D: names and types. O, X, I: every byte. */
export function stateOf([k, p]) {
  try {
    if (k === 'H') return p === 'loopback' ? JSON.stringify((networkInterfaces().lo ?? []).map((a) => a.address)) : p === 'cpus' ? `${availableParallelism()}` : p === 'memory' ? `${totalmem()}` : [ostype(), hostname(), release(), version(), machine()].join(' ');
    // Every node reads these at its start, to size its heap. The input is the machine's limit, not how full it is at this moment (that is ASSUMED
    // not to matter), and a limit is the test's own group's, whose name holds the number of a login.
    if (p === '/proc/meminfo') return /MemTotal.*/.exec(readFileSync(p, 'utf8'))[0];
    if (p.startsWith('/sys/fs/cgroup/')) { const g = `/sys/fs/cgroup${/^0::(.*)$/m.exec(readFileSync('/proc/self/cgroup', 'utf8'))?.[1] ?? ''}/${p.split('/').pop()}`; return existsSync(g) ? `own ${k === 'O' ? readFileSync(g, 'utf8').trim() : 'there'}` : 'own -'; }
    const s = (k === 'L' ? lstatSync : statSync)(p, { throwIfNoEntry: false });
    if (!s) return '-';
    const m = `${type(s)}${(s.mode & 0o7777).toString(8)}`;
    if (k === 'L') return s.isSymbolicLink() ? `l>${readlinkSync(p)}` : s.isFile() ? `${m}:${s.size}` : m;
    if (k === 'A') return m + real(p);
    if (k === 'S') return (s.isFile() ? `${m}:${s.size}` : m) + real(p);
    if (/^\/(proc|sys|dev)\//.test(p)) return `${m}:${s.isFile() ? sha(readFileSync(p)) : ''}`;
    if (s.isDirectory()) return `${m}:${sha(readdirSync(p, { withFileTypes: true }).map((e) => `${e.name}\0${type(e)}`).sort().join('\n'))}`;
    return (s.isFile() ? `${m}:${bytes(p, s)}` : m) + real(p);
  } catch (e) { return `!${e.code}`; }
}
