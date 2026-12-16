import { isoDay, sha256, shape, type Obj } from '../contract/contract.api.ts';
import { estimateTokens } from '../think/index.ts';

const ID = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SCHOOL = /^(cantrip|divination|evocation|abjuration|transmutation|conjuration|meta-magic)$/;
const TIER = /^(T0-cantrip|T1-incantation|T2-runic|T3-mythic)$/;
const EXIT = /^0=pass,1=falsified,2=unmeasurable$/;

function stringList(value: unknown, pattern = /.*/): boolean {
  return Array.isArray(value) && value.every((s: unknown) => typeof s === 'string' && pattern.test(s));
}

export function validateSpell(raw: unknown, body: string) {
  const s = shape();
  const m = s.obj(raw, '', ['schema', 'id', 'title', 'school', 'tier', 'version', 'reviewBy', 'invocation', 'mana',
    'reagents', 'counterspell', 'ablation', 'lineage', 'godQuestionIds', 'evolution', 'compilesToCantrip', 'spellSha256']);
  const section = (name: string, keys: string[]): Obj => s.obj(m[name], name + '.', keys);
  s.str(m, 'schema', '', /^siso\.spell\/1$/);
  const id = s.str(m, 'id', '', ID);
  const title = s.str(m, 'title', '', /^.{3,96}$/);
  const school = s.str(m, 'school', '', SCHOOL);
  const tier = s.str(m, 'tier', '', TIER);
  const version = s.str(m, 'version', '', /^\d+\.\d+\.\d+$/);
  if (isoDay(s.str(m, 'reviewBy', '', /^\d{4}-\d\d-\d\d$/)) === null) throw new Error('Invalid reviewBy');
  if (m['spellSha256'] !== sha256(body)) throw new Error('SPELL.md seal mismatch');
  if (!body.trim()) throw new Error('Empty SPELL.md');

  const invocation = section('invocation', ['auto', 'disableModelInvocation', 'triggers', 'maxActivePeers']);
  s.bool(invocation, 'auto', 'invocation.');
  s.bool(invocation, 'disableModelInvocation', 'invocation.');
  const triggers = s.strs(invocation, 'triggers', 'invocation.', /^.{2,}$/, 12);
  const maxPeers = s.int(invocation, 'maxActivePeers', 'invocation.', 1, 7);
  const mana = section('mana', ['maxTokens', 'targetCastMs', 'preferredModelClass']);
  const ceiling = id === 'superintelligence' ? 650 : tier === 'T1-incantation' ? 450 : Number.MAX_SAFE_INTEGER;
  const maxTokens = s.int(mana, 'maxTokens', 'mana.', 0, ceiling);
  s.int(mana, 'targetCastMs', 'mana.', 1, Number.MAX_SAFE_INTEGER);
  s.str(mana, 'preferredModelClass', 'mana.', /^(none|cheap-rail|frontier|cross-family)$/);
  const keys = ['binaries', 'paths', 'schemas', 'forbids'];
  const reagents = section('reagents', keys);
  for (const key of keys) if (!stringList(reagents[key])) throw new Error('Invalid reagent ' + key);
  const counter = section('counterspell', ['machineGate', 'falsifierCmd', 'exitContract', 'realArtifactTier']);
  s.str(counter, 'machineGate', 'counterspell.', /\S/);
  s.str(counter, 'falsifierCmd', 'counterspell.', /\S/);
  s.str(counter, 'exitContract', 'counterspell.', EXIT);
  s.str(counter, 'realArtifactTier', 'counterspell.', /^(cli|pglite|pg16|browser|recording)$/);
  const ablation = section('ablation', ['status', 'receiptPath', 'deltaPassRatePp', 'deltaCostPct']);
  s.str(ablation, 'status', 'ablation.', /^(untested|passed|disenchanted)$/);
  if (ablation['receiptPath'] !== null) s.str(ablation, 'receiptPath', 'ablation.', /\S/);
  for (const key of ['deltaPassRatePp', 'deltaCostPct']) {
    if (ablation[key] !== null && !Number.isFinite(ablation[key])) throw new Error('Invalid ' + key);
  }
  const lineage = section('lineage', ['peopleGraphIds', 'upstreamRepo', 'upstreamCommit', 'license']);
  if (!stringList(lineage['peopleGraphIds'])) throw new Error('Invalid peopleGraphIds');
  for (const key of ['upstreamRepo', 'upstreamCommit']) if (lineage[key] !== null) s.str(lineage, key, 'lineage.', /\S/);
  s.str(lineage, 'license', 'lineage.', /\S/);
  if ('godQuestionIds' in m && !stringList(m['godQuestionIds'], /^GQ-[A-Z0-9-]+$/)) throw new Error('Invalid godQuestionIds');
  s.bool(m, 'compilesToCantrip', '', false);

  let lineCap = 120;
  let policy = 'human-or-meta-gate';
  if ('evolution' in m) {
    const e = section('evolution', ['aftercastSubSpell', 'autoEvolve', 'maxLinesHardCap', 'promotionPolicy', 'recursionDepthLimit']);
    if (e['aftercastSubSpell'] !== null) s.str(e, 'aftercastSubSpell', 'evolution.', ID);
    const auto = s.bool(e, 'autoEvolve', 'evolution.');
    if (id === 'spell-evolve' && (auto || e['aftercastSubSpell'] !== null)) throw new Error('Recursive evolution');
    lineCap = s.int(e, 'maxLinesHardCap', 'evolution.', 20, 120);
    policy = s.str(e, 'promotionPolicy', 'evolution.', /^(direct-on-green|ablation-gated|human-or-meta-gate)$/);
    s.int(e, 'recursionDepthLimit', 'evolution.', 0, 0);
  }
  if (s.problems.length) throw new Error(s.problems.join(', '));
  if (body.replace(/\r?\n$/, '').split(/\r?\n/).length > lineCap) throw new Error('Spell line budget exceeded');
  if (estimateTokens(body) > maxTokens) throw new Error('Spell token budget exceeded');
  return { id, title, school, tier, version, triggers, maxPeers, maxTokens, policy, body };
}

export type Spell = ReturnType<typeof validateSpell>;
