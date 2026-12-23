#!/usr/bin/env node
// siso-pay-drill: order, pay and refund in your own shop, on a pretend Stripe on this computer, and see what goes wrong.
//   node bin/siso.ts pay-drill <shop file>     (in Bedrock; the shop file may lie in any repo)
// The shop file starts your program and says how to order and where to look; packages/truth/fixtures/pay-shop/drill.mjs is a whole one to copy.
// Nothing leaves this computer and no real key is needed. Exit 0 = every case right; 1 = something is wrong; 2 = usage, or the shop does not start.
import { DRILLS } from '../drills.ts';

process.exit(await DRILLS.pay.run(process.argv.slice(2)));
