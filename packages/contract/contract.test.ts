import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createExtractor } from '../scan/extract.ts';
import type { ScanSpec } from '../scan/index.ts';
import { DEFAULT_GRAMMAR } from './capability.ts';
import { parseBoundaryList } from './boundary.ts';
import { NOODLE_CLASSES } from './failure.ts';
import { createCapabilityParser } from './index.ts';
import { createFailureTaxonomy, logEffects, parseBoundaryEnum } from './contract.api.ts';
import type { Step } from './contract.api.ts';

const WIDE_GRAMMAR = {
  ...DEFAULT_GRAMMAR,
  roleNames: ['Acme', 'Admin', 'Manager', 'Employee', 'VA', 'Chatter', 'DCR', 'CSM', 'Developer', 'Marketing Team', 'Outreach Team', 'HR / Work Force', 'Creator'],
};

test('the capability parser refuses role names, bad segments, mixed separators and non-strings', () => {
  const parse = createCapabilityParser(WIDE_GRAMMAR);
  for (const bad of ['Admin', 'admin', 'Marketing Team', 'creators', 'a..b', 'Creators.read', 'a.b:c', ' a.b', 'a.b.c.d.e', '', 'a.', 7, null]) {
    assert.equal(parse(bad).ok, false, String(bad));
  }
  assert.equal(parse('view.admin').ok, true, 'a role word inside a key is fine; only a key that IS a role is refused');
  const colonOnly = createCapabilityParser({ ...DEFAULT_GRAMMAR, separators: [':'], maxSegments: 2 });
  assert.equal(colonOnly('show:go-live').ok, true);
  assert.equal(colonOnly('show.go-live').ok, false);
  assert.throws(() => createCapabilityParser({ ...DEFAULT_GRAMMAR, separators: [] }));
});

test('open on read: a new enum member mid-deploy is data, not a 500 (#2900)', () => {
  // A recorded slice of a real capability enum (the crucible reads the full live list); the newest key is last.
  const keys = ['users.read', 'roles.read', 'agency-chat:view', 'voice.consent.self', 'shows.schedule.write'];
  const older = keys.slice(0, -1); // the build before the newest capability shipped
  const newest = keys[keys.length - 1] ?? '';
  // A closed parse (z.enum-style) of a role the new schema already granted: the old build refuses the whole row.
  const closed = (v: string) => older.includes(v);
  assert.equal(closed(newest), false);
  const one = parseBoundaryEnum(older, newest);
  assert.deepEqual(one, { ok: true, value: { kind: 'unknown', raw: newest } });
  assert.deepEqual(parseBoundaryEnum(older, older[0]), { ok: true, value: { kind: 'known', value: older[0] } });
  const row = parseBoundaryList(older, ['users.read', newest, 'roles.read']);
  assert.ok(row.ok);
  assert.deepEqual(row.value, { known: ['users.read', 'roles.read'], unknown: [newest] });
  assert.equal(parseBoundaryEnum(older, 42).ok, false, 'a non-string is still refused');
  assert.equal(parseBoundaryList(older, 'users.read').ok, false);
});

test('failure taxonomy: noodle\'s classes map to owner, scope and recoverability; unknown falls back to hard', () => {
  const t = createFailureTaxonomy();
  assert.deepEqual(t.classes, Object.keys(NOODLE_CLASSES));
  assert.deepEqual(t.classify('agent_start_retryable'), { class: 'agent_start_retryable', owner: 'runtime', scope: 'session', recoverability: 'recoverable', known: true });
  assert.equal(t.classify('warning_only').recoverability, 'degrade');
  const unknown = t.classify('site_banned_us');
  assert.equal(unknown.recoverability, 'hard');
  assert.equal(unknown.known, false);
  const custom = createFailureTaxonomy({ site_rate_limited: { owner: 'third_party', scope: 'session', recoverability: 'recoverable' } });
  assert.equal(custom.classify('site_rate_limited').owner, 'third_party');
  assert.equal(custom.classify('backend_invariant').recoverability, 'hard', 'a class outside the table is hard');
});

test('decision contract: a step returns effects, and each effect logs one stable structured line', () => {
  type Effect = { kind: 'send'; to: string } | { kind: 'wait'; ms: number };
  const decide = (n: number): Step<number, Effect> => ({ state: n + 1, effects: [{ kind: 'send', to: 'room-1' }, { kind: 'wait', ms: 5 }] });
  const s = decide(1);
  assert.equal(s.state, 2);
  const lines = logEffects(s, 'trace-7');
  assert.equal(lines.length, 2);
  const parsed = lines.map((l) => JSON.parse(l) as { effect_id: string; kind: string; seq: number });
  assert.deepEqual(parsed.map((p) => [p.kind, p.seq]), [['send', 0], ['wait', 1]]);
  assert.match(parsed[0]?.effect_id ?? '', /^trace-7:0:[0-9a-f]{8}$/);
  assert.deepEqual(logEffects(decide(1), 'trace-7'), lines, 'same decision, same ids');
  assert.notDeepEqual(logEffects({ state: 0, effects: [{ kind: 'send', to: 'room-2' }] }, 'trace-7')[0], lines[0]);
});

test('the barrel exports at most 12 names (counted by the shared scanner)', () => {
  const spec: ScanSpec = {
    testPattern: '$^', bundleBytes: 1e9, maxTextBytes: 1e9, pureGlobs: [], keepTextKinds: [],
    money: { words: [], notAmountWords: [], exemptMarker: '' },
    roles: { identifierWords: [], names: [], calls: [], exemptMarker: '' },
    flaky: { fakeClockMarkers: [], sleepMinMs: 1e9 }, claims: [], claimSkip: [], secrets: { allowMarker: '', realCreators: null },
  };
  const path = new URL('./index.ts', import.meta.url);
  const facts = createExtractor(spec)('packages/contract/index.ts', 'source', readFileSync(path, 'utf8'));
  assert.ok(facts.exports.length <= 12, `${facts.exports.length} exports: ${facts.exports.join(', ')}`);
  assert.equal(facts.exports.length, 12);
});
