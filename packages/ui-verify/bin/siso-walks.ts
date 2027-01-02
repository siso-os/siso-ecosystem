#!/usr/bin/env node
// siso-walks role-walk | form-walk: screens as each role sees them, and fields as a person types into them.
// Exit 0 clean, 1 findings, 2 it could not run.
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, readJsonFile, shape } from '../../contract/contract.api.ts';
import { readCookieFileLines } from '../auth-headers.ts';
import type { Browser } from '../chrome.ts';
import { formatForms, walkForms } from '../form-walk.ts';
import { formatWalk, walkRoles, type RoleWalkOptions, type WalkRole } from '../role-walk.ts';

const USAGE = `usage: siso-walks role-walk --url <app> --manifest <roles.json> [--json]
       siso-walks form-walk --url <page> [<page>...] [--cookie-file <0600 file>] [--json]
`;
const ANY = /\S/, PATH = /^\//;

/** The manifest, read strictly: a misspelt key would leave a screen out without anyone knowing. */
function readManifest(file: string, base: string): RoleWalkOptions {
  const read = shape(), o = read.obj(readJsonFile(file), '', ['home', 'menu', 'denied', 'roles']);
  const list = Array.isArray(o['roles']) ? o['roles'] : [];
  const roles = list.map((one, i): WalkRole => {
    const at = `roles[${i}].`, role = read.obj(one, at, ['name', 'cookieFile', 'offered', 'blocked']);
    const paths = (key: string): string[] => (role[key] === undefined ? [] : read.strs(role, key, at, PATH, 500));
    const cookieFile = read.str(role, 'cookieFile', at, ANY, '');
    return {
      name: read.str(role, 'name', at, ANY), offered: paths('offered'), blocked: paths('blocked'),
      ...(cookieFile ? { cookies: readCookieFileLines(resolve(dirname(file), cookieFile)) } : {}),
    };
  });
  const home = read.str(o, 'home', '', PATH, '/'), denied = read.str(o, 'denied', '', ANY, '');
  const menu = o['menu'];
  if (menu !== undefined && typeof menu !== 'string') read.problems.push('menu: must be a CSS selector');
  if (read.problems.length > 0) throw new Error(`${file}: ${read.problems.join('; ')}`);
  return { base, roles, home, ...(denied ? { denied } : {}), ...(typeof menu === 'string' ? { menu } : {}) };
}

export async function main(argv: readonly string[], out: (text: string) => void, err: (text: string) => void, browser?: Browser): Promise<number> {
  try {
    const { values: o, positionals: [verb, ...more] } = parseArgs({ args: [...argv], allowPositionals: true, options: {
      url: { type: 'string' }, manifest: { type: 'string' }, 'cookie-file': { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' },
    } });
    if (o.help) { out(USAGE); return 0; }
    if (!o.url || (verb !== 'role-walk' && verb !== 'form-walk') || (verb === 'role-walk') !== (o.manifest !== undefined)) { err(USAGE); return 2; }
    const print = <T extends { ok: boolean }>(report: T, say: (report: T) => string): number => {
      out(o.json ? `${JSON.stringify(report)}\n` : say(report));
      return report.ok ? 0 : 1;
    };
    if (o.manifest !== undefined) return print(await walkRoles(readManifest(o.manifest, o.url), browser), formatWalk);
    const cookies = o['cookie-file'] ? readCookieFileLines(o['cookie-file']) : [];
    return print(await walkForms({ urls: [o.url, ...more], cookies }, browser), formatForms);
  } catch (error) {
    err(`siso walk: ${error instanceof Error ? error.message : isRecord(error) ? 'failed' : String(error)}\n`);
    return 2;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2), (text) => { process.stdout.write(text); }, (text) => { process.stderr.write(text); });
}
