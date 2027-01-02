// A shadow trace enters only through here: { "exchanges": [ { route, a, b, c } ] }, each response { status, body }.
// A malformed trace is an error naming the first bad exchange, never a partial diff.
import { isRecord, parseJson } from '../../contract/contract.api.ts'
import type { Exchange, WireResponse } from './diff.ts'

function response(v: unknown, where: string): WireResponse {
  if (!isRecord(v) || !Number.isInteger(v['status'])) throw new Error(`${where}: needs { "status": <integer>, "body" }`)
  return { status: Number(v['status']), body: v['body'] ?? null }
}

/** Parse a trace file's text into exchanges (route, A, B, C), in order. */
export function parseTrace(text: string): Exchange[] {
  const doc = parseJson(text)
  const list = isRecord(doc) ? doc['exchanges'] : undefined
  if (!Array.isArray(list)) throw new Error('trace: needs { "exchanges": [ ... ] }')
  return list.map((x: unknown, i) => {
    if (!isRecord(x) || typeof x['route'] !== 'string') throw new Error(`exchange ${i}: needs a "route" string`)
    const at = `exchange ${i} (${x['route']})`
    return { route: x['route'], a: response(x['a'], `${at} a`), b: response(x['b'], `${at} b`),
      c: response(x['c'], `${at} c`) }
  })
}
