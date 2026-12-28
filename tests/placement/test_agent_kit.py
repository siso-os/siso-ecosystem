"""Compare all tracked paths, including links, with the exact released kit."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tarfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
MANIFEST = 'tests/placement/agent-kit.json'
OLD = 'packs/agent-stack/'


def git(*args):
    return subprocess.check_output(['git', *args], cwd=ROOT, text=True)


def check(tracked, released, manifest, base):
    overlap = tracked & released
    allowed = set(manifest['upstream'])
    collateral = set(manifest['publisher'])
    if overlap != allowed or tracked - released != collateral:
        raise ValueError(f'ownership mismatch: {sorted((overlap ^ allowed) | ((tracked - released) ^ collateral))}')
    for key in ('upstream', 'publisher'):
        if set(manifest[key]) - set(base[key]):
            raise ValueError('retired paths cannot return')


class KitPlacement(unittest.TestCase):
    def test_release(self):
        pin = json.loads((ROOT / 'bin/agent-kit.lock.json').read_text())
        archive = ROOT / '.out/kit' / (pin['sha256'] + '.tar.gz')
        self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(), pin['sha256'])
        with tarfile.open(archive) as tar:
            self.assertEqual(tar.pax_headers['comment'], pin['commit'])
            released = {m.name.removeprefix('work/kit/') for m in tar
                        if m.name.startswith('work/kit/') and not m.isdir()}
        tracked = {name[len(OLD):] for name in git('ls-files', '-z', '--', OLD).split('\0') if name}
        manifest = json.loads((ROOT / MANIFEST).read_text())
        ref = os.getenv('PLACEMENT_BASE') or 'HEAD'
        base = json.loads(git('show', ref + ':' + MANIFEST)) if git('ls-tree', ref, MANIFEST) else manifest
        check(tracked, released, manifest, base)

    def test_new_stale_and_restored(self):
        current = {'upstream': ['a'], 'publisher': []}
        empty = {'upstream': [], 'publisher': []}
        for files, base in [({'a', 'link'}, current), (set(), current), ({'a'}, empty)]:
            with self.subTest(files=files), self.assertRaises(ValueError):
                check(files, {'a', 'link'}, current, base)
