import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { must } from '../../contract/index.ts';
import { field, parseStrictJson, sha256 } from '../../contract/contract.api.ts';
import { validateSpell } from './schema.ts';

const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false });
const LOCK = 'siso.spell-lock/1';

function directory(path: string): boolean {
  const info = stat(path);
  if (info && !info.isDirectory()) throw new Error('Expected plain directory: ' + path);
  return Boolean(info);
}

function source(path: string): string {
  if (!lstatSync(path).isFile()) throw new Error('Expected regular file: ' + path);
  return readFileSync(path, { encoding: 'utf8' });
}

export function scanSpells(repo: string) {
  const root = resolve(repo, 'spells');
  directory(root);
  const ids = readdirSync(root).toSorted();
  if (!ids.length) throw new Error('Empty grimoire');
  return ids.map(id => {
    const dir = join(root, id);
    directory(dir);
    const file = join(dir, 'SPELL.md');
    const manifest = source(join(dir, 'spell.json'));
    const spell = validateSpell(must(parseStrictJson(manifest)), source(file));
    if (spell.id !== id) throw new Error('Spell directory mismatch: ' + id);
    return Object.assign(spell, { file, manifestSha256: sha256(manifest) });
  });
}

/** Plan both projections before writing. Existing native skills stay in place and count toward the cap. */
export function compileSpells(repo: string, target = repo, verify = false) {
  const spells = scanSpells(repo);
  const root = resolve(target);
  directory(root);
  const entries = spells.map(({ id, body, manifestSha256 }) => ({ id, spellSha256: sha256(body), manifestSha256 }));
  const lock = join(root, 'siso-kit.lock.json');
  const text = JSON.stringify({ schema: LOCK, spells: entries }, null, 2) + '\n';
  const prior = stat(lock) ? source(lock) : '';
  if (verify && prior !== text) throw new Error('Spell lock drift');
  if (stat(lock) && field(must(parseStrictJson(prior)), 'schema') !== LOCK) throw new Error('Unmanaged lock');
  const pending = new Map<string, string>();
  for (const harness of ['.claude', '.agents']) {
    directory(join(root, harness));
    const skills = join(root, harness, 'skills');
    const peers = new Set(spells.map(s => s.id));
    if (directory(skills)) {
      for (const name of readdirSync(skills)) {
        if (stat(join(skills, name, 'SKILL.md'))) peers.add(name);
      }
    }
    if (spells.some(s => peers.size > s.maxPeers)) throw new Error('Active peer cap exceeded');
    for (const { id, file } of spells) {
      const dir = join(skills, id);
      directory(dir);
      const link = join(dir, 'SKILL.md');
      const dest = relative(dir, file);
      const info = stat(link);
      if (info) {
        if (!info.isSymbolicLink() || readlinkSync(link) !== dest) throw new Error('Skill collision: ' + id);
      } else if (verify) throw new Error('Missing projection: ' + id);
      else pending.set(link, dest);
    }
  }
  for (const [link, dest] of pending) {
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(dest, link);
  }
  if (prior !== text) writeFileSync(lock, text);
  return entries;
}
