// The whole recipe on a three-page app, in a real Chrome: node packages/screen-map/example/run.ts
// 1. The map and the code agree. 2. Every screen is clean. 3. Every planted mistake is found for the right reason.
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { must } from '../../contract/index.ts';
import { readJsonFile } from '../../contract/contract.api.ts';
import { openChrome } from '../../ui-verify/index.ts';
import { mapGaps, parseScreenMap, parseScreenPlants, provePlants, surfacesIn, walkScreens } from '../index.ts';
import type { WalkReport } from '../index.ts';

const HERE = import.meta.dirname, APP = join(HERE, 'app');
const map = must(parseScreenMap(readJsonFile(join(HERE, 'map.json'))));
const plants = must(parseScreenPlants(readJsonFile(join(HERE, 'plants.json'))));
const gaps = mapGaps(map, surfacesIn(new Map(readdirSync(APP).map((name) => [name, readFileSync(join(APP, name), 'utf8')]))));

/** Your own start command goes here: serve the app in `dir` on a free port, walk it, stop it. */
async function walk(dir: string, only: readonly string[]): Promise<WalkReport> {
  const pages = new Map(readdirSync(join(dir, 'app')).map((name) => [`/${name}`, readFileSync(join(dir, 'app', name))]));
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'https://x').pathname, page = pages.get(path);
    res.writeHead(page === undefined ? 404 : 200, { 'content-type': path.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8' }).end(page);
  });
  await new Promise<void>((ready) => { server.listen(0, '127.0.0.1', ready); });
  const at = server.address(), port = typeof at === 'object' && at !== null ? at.port : 0;
  const browser = await openChrome();
  try {
    return await walkScreens({ map, origin: `http://127.0.0.1:${port}`, browser, only, limitMs: 2_000 });
  } finally { await browser.close(); server.close(); }
}

const say = (line: string): void => { process.stdout.write(`${line}\n`); };
const report = await provePlants({ app: HERE, map, plants, walk });
for (const gap of gaps) say(`GAP     ${gap.kind} ${gap.key}: ${gap.line}`);
for (const { id, faults } of report.before.screens) {
  say(`${faults.length === 0 ? 'clean ' : 'FAULTY'}  ${id} ${faults.map((f) => `${f.kind}: ${f.line}`).join('; ')}`);
}
for (const row of report.rows) say(`${row.status.padEnd(7)} ${row.id}: ${row.detail}`);
for (const id of report.unplanted) say(`NO PLANT for ${id}`);
process.exitCode = report.ok && gaps.length === 0 ? 0 : 1;
