#!/usr/bin/env node
// siso-pay-drill: order, pay and refund in your own shop, on a pretend Stripe on this computer, and see what goes wrong.
//   node bin/siso.ts pay-drill <shop file>     (in Bedrock; the shop file may lie in any repo)
// The shop file starts your program and says how to order and where to look; packages/truth/fixtures/pay-shop/drill.mjs is a whole one to copy.
// Nothing leaves this computer and no real key is needed. Exit 0 = every case right; 1 = something is wrong; 2 = usage, or the shop does not start.
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord } from '../../contract/contract.api.ts';
import { formatDrill, payDrill } from '../pay-drill.ts';
import type { Shop } from '../pay-drill.ts';

const EXAMPLE = join(import.meta.dirname, '../fixtures/pay-shop/drill.mjs');

function isShop(v: unknown): v is Shop {
  if (!isRecord(v) || typeof v['webhook'] !== 'string' || !['start', 'order', 'look'].every((k) => typeof v[k] === 'function')) return false;
  const { states } = v;
  return isRecord(states) && ['waiting', 'paid', 'cancelled'].every((k) => k in states);
}

async function main(args: readonly string[]): Promise<number> {
  const [file] = args;
  if (file === undefined || file.startsWith('-') || args.length > 1) {
    process.stderr.write(`usage: siso pay-drill <shop file>\nTo write one, copy ${EXAMPLE}\n`);
    return 2;
  }
  try {
    const loaded: unknown = await import(pathToFileURL(resolve(file)).href);
    const shop = isRecord(loaded) ? loaded['default'] : undefined;
    if (!isShop(shop)) throw new Error(`${file} must export webhook, states { waiting, paid, cancelled }, start, order and look as its default`);
    const results = await payDrill(shop);
    process.stdout.write(formatDrill(results));
    return results.every((r) => r.ok) ? 0 : 1;
  } catch (e) {
    process.stderr.write(`siso pay-drill: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}
process.exit(await main(process.argv.slice(2)));
