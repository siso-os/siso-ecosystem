// Lets any TypeScript function race a program in another language: a line of JSON in (the arguments, an array), a line of JSON
// out (its answer). A refusal is an answer too: {"throws":"<name>"}. What JSON cannot say is spelled out, so -0 is never 0.
// It takes nothing from the rest of the house: it is started for every planted mistake, and what it loads is time.
//   node serve.ts <file.ts> <function>
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function spell(v: unknown): unknown {
  if (typeof v === 'number') return Object.is(v, -0) ? { $: '-0' } : Number.isFinite(v) ? v : { $: String(v) };
  if (typeof v === 'bigint') return { $: `${v}n` };
  if (v === undefined || typeof v === 'function' || typeof v === 'symbol') return { $: typeof v };
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(spell);
  if (v instanceof Date) return { $: `date ${v.getTime()}` };
  if (v instanceof Map || v instanceof Set) return { $: v.constructor.name, of: [...v].map(spell) };
  return Object.fromEntries(Object.entries(v).toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, spell(x)]));
}

async function main(file: string, name: string): Promise<void> {
  const loaded = await import(pathToFileURL(resolve(file)).href) as Record<string, unknown>;
  const fn = loaded[name];
  if (typeof fn !== 'function') throw new Error(`race: ${file} has no function ${name}`);
  const out: string[] = [];
  for (const line of readFileSync(0, 'utf8').split('\n')) {
    if (line === '') continue;
    const args: unknown = JSON.parse(line);
    if (!Array.isArray(args)) throw new Error(`race: not a case: ${line}`);
    try { out.push(JSON.stringify(spell(await fn(...args)))); } catch (e) {
      // Behind the fence it may only read. What it does to the world would never be compared here.
      const { code, permission } = Object(e) as { readonly code?: unknown; readonly permission?: unknown };
      if (code === 'ERR_ACCESS_DENIED') throw new Error(`${name} reaches outside itself (${String(permission)}): race it as a program`, { cause: e });
      out.push(JSON.stringify({ throws: e instanceof Error ? e.name : typeof e }));
    }
  }
  process.stdout.write(out.length ? `${out.join('\n')}\n` : '');
}

const [file, name] = process.argv.slice(2);
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) && file && name) await main(file, name);
