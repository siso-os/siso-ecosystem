// screen-calls: every call a screen makes must match a route the server registers. Settings are the `routeWire` section.
//   node bin/siso.ts screen-calls --config FILE [--repo DIR] [--json]
// Exit: 0 every followed call has a route, 1 one has none, 2 bad settings or NOT MEASURED (no call or no route was found).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkRouteWireAt, formatReport, isRecord, routeWireOptions } from '../gates/index.ts';

const USAGE = 'usage: screen-calls --config FILE [--repo DIR] [--json]\n';
const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};

function run(): number {
  const configPath = arg('--config');
  if (configPath === undefined) {
    process.stderr.write(USAGE);
    return 2;
  }
  const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
  const part = isRecord(parsed) && isRecord(parsed['routeWire']) ? parsed['routeWire'] : undefined;
  if (part === undefined) {
    process.stderr.write(`screen-calls: ${configPath} has no routeWire section\n`);
    return 2;
  }
  const r = checkRouteWireAt(resolve(arg('--repo') ?? '.'), routeWireOptions(part));
  const seen = (r.stats['checked'] ?? 0) > 0 && (r.stats['routes'] ?? 0) > 0;
  const summary = `${r.stats['clientCalls'] ?? 0} screen calls, ${r.stats['routes'] ?? 0} routes, ${r.stats['notFollowed'] ?? 0} calls not followed, `
    + `${r.stats['prefixOnly'] ?? 0} matched by a path prefix only (not proven)`;
  process.stdout.write(argv.includes('--json') ? `${JSON.stringify(r, null, 2)}\n` : `${formatReport(r)}\n${seen ? summary : `NOT MEASURED: ${summary}`}\n`);
  if (r.findings.some((f) => f.severity === 'hard' && !['no-routes', 'no-client-calls'].includes(f.code))) return 1;
  return seen ? 0 : 2;
}

process.exitCode = run();
