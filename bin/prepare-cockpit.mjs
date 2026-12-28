// Keep release inputs out of the editable tree. Extract only named files to stdout.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import lock from './agent-kit.lock.json' with { type: 'json' };

const out = join(import.meta.dirname, '..', '.out', 'kit');
mkdirSync(out, { recursive: true });
const archive = join(out, lock.sha256 + '.tar.gz');
const cached = existsSync(archive);
const bytes = cached ? readFileSync(archive) : execFileSync('curl',
  ['--proto', '=https', '--proto-redir', '=https', '-fsSL', lock.url], { maxBuffer: 8 * 1024 * 1024 });
if (createHash('sha256').update(bytes).digest('hex') !== lock.sha256) throw new Error('Agent kit checksum mismatch');
function install(path, content) {
  const tmp = path + '.' + process.pid;
  writeFileSync(tmp, content, { flag: 'wx' });
  renameSync(tmp, path);
}
if (!cached) install(archive, bytes);
for (const name of ['cockpit.ts', 'exit-drill.ts', 'leak.ts', 'parse-json.ts']) {
  const source = execFileSync('tar', ['-xzOf', '-', 'work/kit/src/' + name], { input: bytes });
  if (!source.length) throw new Error('Empty kit module ' + name);
  install(join(out, name), source);
}
