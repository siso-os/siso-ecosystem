// ustar: a deterministic .tar.gz writer and a fail-closed reader, enough for release artifacts and nothing more.
// It lives here because the kit takes no npm dependency and system tar follows symlinks and accepts `..`, absolute
// names, devices and hard links unless every flag is right. The writer emits POSIX ustar: sorted names, mtime 0,
// uid/gid 0, no user names, mode 0644 or 0755, so the same tree always gives the same bytes and the same SHA-256.
// The reader accepts only regular files and directories under short, plain relative names. Anything else refuses the
// whole archive before a byte is written: links, devices, fifos, pax or GNU headers, `..`, absolute or odd names,
// duplicates, a bad checksum, trailing junk, or too many or too large entries. gunzip is capped so a gzip bomb fails.
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { err, ok, type Parsed } from '../../contract/index.ts'

export interface TarFile { readonly path: string; readonly data: Uint8Array; readonly executable: boolean }
export interface TarEntry { readonly path: string; readonly type: 'file' | 'dir'; readonly data: Uint8Array; readonly executable: boolean }
export interface TarLimits { readonly maxBytes: number; readonly maxFiles: number; readonly maxFileBytes: number }
export const TAR_LIMITS: TarLimits = { maxBytes: 512 * 1024 * 1024, maxFiles: 20_000, maxFileBytes: 256 * 1024 * 1024 }

const BLOCK = 512
const SEGMENT = /^[A-Za-z0-9._@+-]+$/

/** Why `p` is not a safe archive name, or null when it is: relative, plain characters, no `.` or `..`, <= 255 bytes. */
export function unsafePath(p: string): string | null {
  if (p.length === 0 || p.length > 255) return `name of ${p.length} chars (1..255 allowed)`
  if (p.startsWith('/')) return 'absolute name'
  const segs = p.split('/')
  for (const s of segs) {
    if (s === '') return 'empty path segment'
    if (s === '.' || s === '..') return `"${s}" segment`
    if (!SEGMENT.test(s)) return 'characters outside [A-Za-z0-9._@+-]'
  }
  return null
}

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { fatal: false })

function putStr(h: Uint8Array, off: number, len: number, s: string): void {
  const b = enc.encode(s)
  if (b.length > len) throw new Error(`ustar field overflow at ${off}`)
  h.set(b, off)
}
const octal = (n: number, width: number): string => `${n.toString(8).padStart(width - 1, '0')}\0`

function splitName(path: string): { name: string; prefix: string } | null {
  if (path.length <= 100) return { name: path, prefix: '' }
  for (let i = path.length - 1; i > 0; i--) {
    if (path[i] !== '/') continue
    const prefix = path.slice(0, i), name = path.slice(i + 1)
    if (prefix.length <= 155 && name.length <= 100 && name.length > 0) return { name, prefix }
  }
  return null
}

function checksum(h: Uint8Array): number {
  let sum = 0
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (h[i] ?? 0)
  return sum
}

function header(path: string, size: number, executable: boolean): Uint8Array {
  const parts = splitName(path)
  if (parts === null) throw new Error(`cannot store ${path} in ustar`)
  const h = new Uint8Array(BLOCK)
  putStr(h, 0, 100, parts.name)
  putStr(h, 100, 8, octal(executable ? 0o755 : 0o644, 8))
  putStr(h, 108, 8, octal(0, 8))
  putStr(h, 116, 8, octal(0, 8))
  putStr(h, 124, 12, octal(size, 12))
  putStr(h, 136, 12, octal(0, 12))
  h[156] = 0x30 // '0' regular file
  putStr(h, 257, 6, 'ustar\0')
  putStr(h, 263, 2, '00')
  putStr(h, 329, 8, octal(0, 8))
  putStr(h, 337, 8, octal(0, 8))
  putStr(h, 345, 155, parts.prefix)
  putStr(h, 148, 8, `${checksum(h).toString(8).padStart(6, '0')}\0 `)
  return h
}

/** Deterministic .tar.gz of `files` (sorted by name; duplicate or unsafe names throw). */
export function packTarGz(files: readonly TarFile[]): Uint8Array {
  const sorted = files.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const chunks: Uint8Array[] = []
  let prev: string | null = null
  for (const f of sorted) {
    const bad = unsafePath(f.path)
    if (bad !== null) throw new Error(`refusing to pack ${JSON.stringify(f.path)}: ${bad}`)
    if (f.path === prev) throw new Error(`duplicate name ${f.path}`)
    prev = f.path
    chunks.push(header(f.path, f.data.byteLength, f.executable), f.data)
    const pad = (BLOCK - (f.data.byteLength % BLOCK)) % BLOCK
    if (pad > 0) chunks.push(new Uint8Array(pad))
  }
  chunks.push(new Uint8Array(BLOCK * 2))
  return new Uint8Array(gzipSync(Buffer.concat(chunks), { level: 9 }))
}

/** Every regular file under `dir` as TarFile (a symlink, socket or device anywhere refuses the whole tree). */
export function collectDir(dir: string): Parsed<TarFile[]> {
  const out: TarFile[] = []
  const walk = (rel: string): string | null => {
    const abs = rel === '' ? dir : join(dir, rel)
    for (const name of readdirSync(abs).toSorted()) {
      const r = rel === '' ? name : `${rel}/${name}`
      const st = lstatSync(join(dir, r))
      if (st.isSymbolicLink()) return `${r} is a symlink (releases carry files, never links)`
      if (st.isDirectory()) { const bad = walk(r); if (bad !== null) return bad; continue }
      if (!st.isFile()) return `${r} is not a regular file`
      const unsafe = unsafePath(r)
      if (unsafe !== null) return `${r}: ${unsafe}`
      out.push({ path: r, data: readFileSync(join(dir, r)), executable: (st.mode & 0o111) !== 0 })
    }
    return null
  }
  const bad = walk('')
  return bad === null ? ok(out) : err(bad)
}

function field(h: Uint8Array, off: number, len: number): string {
  const slice = h.subarray(off, off + len)
  const nul = slice.indexOf(0)
  return dec.decode(nul === -1 ? slice : slice.subarray(0, nul))
}
function octalField(h: Uint8Array, off: number, len: number): number | null {
  if (((h[off] ?? 0) & 0x80) !== 0) return null // base-256 sizes are never produced by packTarGz
  const s = field(h, off, len).trim()
  if (!/^[0-7]{1,12}$/.test(s)) return null
  const n = Number.parseInt(s, 8)
  return Number.isSafeInteger(n) ? n : null
}

/** Parse a .tar.gz strictly. Never throws; a problem anywhere refuses the whole archive. */
export function readTarGz(bytes: Uint8Array, limits: TarLimits = TAR_LIMITS): Parsed<TarEntry[]> {
  let raw: Uint8Array
  try {
    raw = gunzipSync(bytes, { maxOutputLength: limits.maxBytes + BLOCK * 4 })
  } catch (e) {
    return err(`not a readable gzip stream within ${limits.maxBytes} bytes (${(e as Error).message.slice(0, 120)})`)
  }
  if (raw.byteLength % BLOCK !== 0) return err('tar stream is not a whole number of 512-byte blocks')
  const entries: TarEntry[] = []
  const seen = new Set<string>()
  const files = new Set<string>()
  const parents = new Set<string>()
  let total = 0
  let off = 0
  let ended = false
  while (off + BLOCK <= raw.byteLength) {
    const h = raw.subarray(off, off + BLOCK)
    if (h.every((b) => b === 0)) { ended = true; break }
    const sum = octalField(h, 148, 8)
    if (sum === null || sum !== checksum(h)) return err(`bad header checksum at byte ${off}`)
    if (field(h, 257, 6) !== 'ustar' || field(h, 263, 2) !== '00') return err(`entry at byte ${off} is not POSIX ustar`)
    const type = String.fromCharCode(h[156] ?? 0)
    const prefix = field(h, 345, 155)
    let path = prefix === '' ? field(h, 0, 100) : `${prefix}/${field(h, 0, 100)}`
    const size = octalField(h, 124, 12)
    const mode = octalField(h, 100, 8)
    if (size === null || mode === null) return err(`unreadable size or mode for ${JSON.stringify(path)}`)
    if (type !== '0' && type !== '\0' && type !== '5') {
      const what: Record<string, string> = {
        '1': 'hard link', '2': 'symlink', '3': 'character device', '4': 'block device', '6': 'fifo',
        x: 'pax header', g: 'pax global header', L: 'GNU long name', K: 'GNU long link',
      }
      return err(`${JSON.stringify(path)} is a ${what[type] ?? `type ${JSON.stringify(type)} entry`}: only files and directories are allowed`)
    }
    const isDir = type === '5'
    if (isDir && path.endsWith('/')) path = path.slice(0, -1)
    const bad = unsafePath(path)
    if (bad !== null) return err(`unsafe name ${JSON.stringify(path)}: ${bad}`)
    if (seen.has(path)) return err(`duplicate entry ${path}`)
    const segs = path.split('/')
    for (let i = 1; i < segs.length; i++) {
      const parent = segs.slice(0, i).join('/')
      if (files.has(parent)) return err(`${path} is nested under the file ${parent}`)
    }
    if (!isDir && parents.has(path)) return err(`file ${path} would replace a directory of the same name`)
    if (isDir && size !== 0) return err(`directory ${path} claims ${size} bytes`)
    if (size > limits.maxFileBytes) return err(`${path} is ${size} bytes (max ${limits.maxFileBytes})`)
    total += size
    if (total > limits.maxBytes) return err(`archive unpacks to more than ${limits.maxBytes} bytes`)
    if (entries.length + 1 > limits.maxFiles) return err(`archive has more than ${limits.maxFiles} entries`)
    const start = off + BLOCK
    const end = start + size
    if (end > raw.byteLength) return err(`${path} runs past the end of the archive`)
    seen.add(path)
    if (!isDir) files.add(path)
    for (let i = 1; i < segs.length; i++) parents.add(segs.slice(0, i).join('/'))
    entries.push({ path, type: isDir ? 'dir' : 'file', data: raw.slice(start, end), executable: (mode & 0o111) !== 0 })
    off = start + Math.ceil(size / BLOCK) * BLOCK
  }
  if (!ended) return err('archive has no end-of-archive marker')
  if (raw.subarray(off).some((b) => b !== 0)) return err('data after the end-of-archive marker')
  return ok(entries)
}

/**
 * Write parsed entries under `dest`, which must be a fresh empty directory the caller just created (mkdtemp): files
 * are created with flag `wx` (never overwrite, never through an existing link) and modes 0644 or 0755 only.
 */
export function writeEntries(entries: readonly TarEntry[], dest: string): void {
  for (const e of entries) {
    const abs = join(dest, e.path)
    if (e.type === 'dir') { mkdirSync(abs, { recursive: true, mode: 0o755 }); continue }
    const slash = e.path.lastIndexOf('/')
    if (slash > 0) mkdirSync(join(dest, e.path.slice(0, slash)), { recursive: true, mode: 0o755 })
    writeFileSync(abs, e.data, { flag: 'wx', mode: e.executable ? 0o755 : 0o644 })
    chmodSync(abs, e.executable ? 0o755 : 0o644)
  }
}
