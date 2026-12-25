// Path mapping, JSON modules and a cycle of types.
// @resolveJsonModule: true
// @module: esnext
// @moduleResolution: bundler
// @filename: tsconfig.json
{ "compilerOptions": { "strict": true, "noEmit": true, "module": "esnext", "moduleResolution": "bundler", "resolveJsonModule": true, "paths": { "@/*": ["./src/*"] } }, "include": ["src"] }
// @filename: src/data.json
{ "port": 80, "hosts": ["a"], "tls": null }
// @filename: src/a.ts
import type { B } from '@/b';
export interface A { b: B; port: number }
// @filename: src/b.ts
import type { A } from '@/a';
export interface B { a: A | null }
// @filename: src/main.ts
// @expect: TS2322, TS2307
import data from '@/data.json';
import type { A } from '@/a';
import { gone } from '@/gone';
const a: A = { b: { a: null }, port: data.hosts };
const tls: string = data.tls;
export { a, tls, gone };
