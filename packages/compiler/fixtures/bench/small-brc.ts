// Stands in for brc.wasm: a real WebAssembly module, built here, with brc's three exports and answers it was given beforehand.
// So everything around brc runs as it does in earnest, and nothing has to be downloaded.
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const uleb = (n: number): number[] => (n < 0x80 ? [n] : [(n & 0x7f) | 0x80, ...uleb(n >>> 7)]);
const sleb = (n: number): number[] => (n >= -64 && n < 64 ? [n & 0x7f] : [(n & 0x7f) | 0x80, ...sleb(n >> 7)]);
const vec = (items: readonly (readonly number[])[]): number[] => [...uleb(items.length), ...items.flat()];
const section = (id: number, body: readonly number[]): number[] => [id, ...uleb(body.length), ...body];
const named = (name: string, kind: number, index: number): number[] => [...uleb(name.length), ...Buffer.from(name), kind, index];
const num = (n: number): number[] => [0x41, ...sleb(n)];
const get = (n: number): number[] => [0x20, n];
const set = (n: number): number[] => [0x21, n];
const I32 = 0x7f;

/** FNV-1a, which the module works out again for what it is asked. */
const hash = (bytes: Uint8Array): number => bytes.reduce((h, byte) => Math.imul(h ^ byte, 16_777_619), -2_128_831_035);

/** `answers`: what it says to each source. Null stops it, as a file it cannot take stops brc. To anything else it says -1. */
export function smallBrc(answers: Iterable<readonly [string, string | Uint8Array | null]>, pages = 200): Uint8Array {
  const data: number[] = [];
  const cases = [...answers].flatMap(([source, answer]) => {
    const asked = [...get(5), ...num(hash(Buffer.from(source))), 0x46, 0x04, 0x40];
    if (answer === null) return [...asked, 0x00, 0x0b];
    const bytes = Buffer.from(answer);
    const at = data.length;
    for (const byte of bytes) data.push(byte);
    return [...asked, ...get(2), ...num(at), ...num(bytes.length), 0xfc, 0x0a, 0, 0, ...num(bytes.length), 0x0f, 0x0b];
  });
  // for (i = 0; i < length; i += 1) h = (h ^ input[i]) * 16777619
  const hashed = [
    ...num(-2_128_831_035), ...set(5), 0x02, 0x40, 0x03, 0x40, ...get(4), ...get(1), 0x4f, 0x0d, 1,
    ...get(5), ...get(0), ...get(4), 0x6a, 0x2d, 0, 0, 0x73, ...num(16_777_619), 0x6c, ...set(5), ...get(4), ...num(1), 0x6a, ...set(4), 0x0c, 0, 0x0b, 0x0b,
  ];
  const compile = [1, 2, I32, ...hashed, ...cases, ...num(-1), 0x0b];
  // Room is handed out once and never taken back. 0 when there is none left.
  const alloc = [
    1, 1, I32, 0x23, 0, ...set(2), 0x23, 0, ...get(0), 0x6a, ...num(pages * 65_536), 0x4b, 0x04, 0x40, ...num(0), 0x0f, 0x0b,
    ...get(2), ...get(0), 0x6a, 0x24, 0, ...get(2), 0x0b,
  ];
  return Uint8Array.from([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(1, vec([[0x60, 2, I32, I32, 1, I32], [0x60, 4, I32, I32, I32, I32, 1, I32]])),
    ...section(3, vec([[0], [1]])),
    ...section(5, vec([[0, ...uleb(pages)]])),
    ...section(6, vec([[I32, 1, ...num(Math.ceil((data.length + 1) / 16) * 16), 0x0b]])),
    ...section(7, vec([named('memory', 2, 0), named('blood_alloc', 0, 0), named('brc_compile', 0, 1)])),
    ...section(10, vec([alloc, compile].map((body) => [...uleb(body.length), ...body]))),
    ...section(11, vec([[0, ...num(0), 0x0b, ...uleb(data.length), ...data]])),
  ]);
}

const PACKAGES: Readonly<Record<string, string>> = {
  'react/jsx-runtime.js': "module.exports = require('./index.js').jsxRuntime;",
  'react/compiler-runtime.js': "module.exports = require('./index.js').compilerRuntime;",
  'react-dom/index.js': 'module.exports = {};',
  'react-dom/client.js': "module.exports = require('react').client;",
  '@babel/core/index.js': "module.exports = { transformSync: require('official').babel };",
  'babel-plugin-react-compiler/index.js': "module.exports = { default: require('official').plugin };",
  'oxc-transform-react/index.js': "module.exports = { transformSync: require('official').oxc };",
};
/** Puts the stand-ins where `NODE_PATH` can find them, under the names the bench loads. Gives back the folder. */
export function installStandIns(dir: string): string {
  const modules = join(dir, 'node_modules');
  for (const name of ['react', 'jsdom', 'official']) {
    mkdirSync(join(modules, name), { recursive: true });
    copyFileSync(new URL(`${name}.cjs`, import.meta.url), join(modules, name, 'index.js'));
  }
  for (const [path, code] of Object.entries(PACKAGES)) {
    mkdirSync(dirname(join(modules, path)), { recursive: true });
    writeFileSync(join(modules, path), `${code}\n`);
  }
  return modules;
}
