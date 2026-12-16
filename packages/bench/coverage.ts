import { categories, categoryIds, lower } from './categories.ts';
import type { Category, Reading } from './categories.ts';
import { comparable, multiplier, sameMetric } from './history.ts';
import type { Snapshot } from './history.ts';

interface Regression { id: string; against: string; reason: string; factor: number | null }
interface CategoryCoverage {
  status: 'MEASURED' | 'UNMEASURED' | 'PARTIAL' | 'FAILED';
  count: number; measured: number; unmeasured: number; failed: number; targetMin: number; coveragePct: number; bestMultiplier: number | null;
  regressions: Regression[];
}
interface Target { category: Category; kind: string; probe: string; message: string; priority: number; weight: number }
function changes(snap: Snapshot, refs: [string, Snapshot | undefined][], category: Category) {
  const rows = snap.results.filter(r => r.category === category);
  const current = new Map(rows.map(r => [r.id, r]));
  const regressions: Regression[] = rows.filter(r => r.status === 'FAILED').map(r => ({ id: r.id, against: 'run', reason: 'red exit', factor: null }));
  for (const [against, ref] of refs) {
    if (ref === undefined || comparable(ref, snap) === false) continue;
    for (const old of ref.results.filter(r => r.category === category && r.status === 'MEASURED')) {
      const now = current.get(old.id);
      if (now === undefined || now.status === 'UNMEASURED') regressions.push({ id: old.id, against, reason: 'lost measurement', factor: null });
      else if (sameMetric(old, now) && typeof now.value === 'number' && typeof old.value === 'number' && now.status === 'MEASURED'
        && old.exitCode === 0 && now.exitCode === 0) {
        const worse = now.polarity === lower ? now.value > old.value : now.value < old.value;
        if (worse) {
          const gain = multiplier(ref, snap, now);
          const factor = gain && Number.isFinite(1 / gain) ? 1 / gain : null;
          regressions.push({ id: now.id, against, reason: 'value regressed', factor });
        }
      }
    }
  }
  return regressions;
}
function target(category: Category, c: CategoryCoverage, rows: Reading[]): Target | undefined {
  const prefix = category + ' ';
  const worst = c.regressions.toSorted((a, b) => {
    const severity = (r: Regression) => r.reason === 'red exit' ? 3 : r.reason === 'lost measurement' ? 2 : 1;
    return severity(b) - severity(a) || (b.factor ?? 0) - (a.factor ?? 0);
  })[0];
  if (worst) {
    const factor = worst.factor === null ? '' : ' ' + worst.factor.toFixed(2) + 'x';
    const message = prefix + worst.id + ' ' + worst.reason + factor + '. Fix before shipping.';
    return { category, probe: worst.id, kind: 'regression', priority: 0, weight: worst.factor ?? Number.MAX_SAFE_INTEGER, message };
  }
  const failedSafety = rows.find(r => r.category === 'upgrade-safety' && r.status === 'MEASURED' && r.value === 0);
  if (failedSafety) {
    const action = failedSafety.id === 'adopt-local-edit' ? 'Preserve the consumer edit.' : 'Fix the failing upgrade.';
    return { category, probe: failedSafety.id, kind: 'safety', priority: 1, weight: 1, message: prefix + failedSafety.id + ' passed 0%. ' + action };
  }
  const opportunities = rows.flatMap(r => {
    if (r.id === 'net-delta') return [];
    if ((r.unit === '%' || r.unit === 'score/100') && r.polarity === 'higher-is-better' && r.status === 'MEASURED'
      && r.exitCode === 0 && typeof r.value === 'number' && r.value > 0 && r.value < 100) {
      return [{ id: r.id, bound: 100 / r.value }];
    }
    return [];
  }).toSorted((a, b) => b.bound - a.bound || (a.id < b.id ? -1 : 1));
  const best = opportunities[0];
  const upside = best ? { category, probe: best.id, kind: 'headroom', priority: best.bound >= 10 ? 3 : 5, weight: best.bound,
    message: prefix + best.id + ' has a ' + best.bound.toFixed(2) + 'x upper bound at 100. Test a change against this probe.' } : undefined;
  if (upside && upside.weight >= 10) return upside;
  const missing = rows.find(r => r.status === 'UNMEASURED');
  if (missing || c.measured < c.targetMin) {
    const probe = missing?.id ?? 'new probe';
    const action = missing ? 'measure ' + probe : 'add a probe';
    const message = prefix + c.measured + ' measured, ' + c.unmeasured + ' unmeasured (target ' + c.targetMin + '). Next: ' + action + '.';
    return { category, probe, kind: 'gap', priority: c.measured === 0 ? 2 : 4,
      weight: (100 - c.coveragePct) + c.unmeasured / Math.max(1, c.count), message };
  }
  return upside;
}

export function coverage(snap: Snapshot, history: Snapshot[], baselineVersion?: string) {
  const previous = history.at(-1);
  const baseline = history.find(s => s.repo === snap.repo && (baselineVersion === undefined || s.version === baselineVersion));
  const refs: [string, Snapshot | undefined][] = [['previous', previous], ['baseline', baseline]];
  const comparisons = snap.results.map(r => ({ id: r.id, previous: multiplier(previous, snap, r), baseline: multiplier(baseline, snap, r) }));
  const reports: Partial<Record<Category, CategoryCoverage>> = {};
  const ranked: Target[] = [];
  for (const category of categoryIds) {
    const rows = snap.results.filter(r => r.category === category);
    const measured = rows.filter(r => r.status === 'MEASURED').length;
    const ids = new Set(rows.map(r => r.id));
    const gains = comparisons.flatMap(c => ids.has(c.id) ? [c.previous, c.baseline] : []).filter((n): n is number => typeof n === 'number');
    const targetMin = categories[category].targetMin;
    const failed = rows.filter(r => r.status === 'FAILED').length;
    const status = failed ? 'FAILED' : measured === 0 ? 'UNMEASURED' : measured === rows.length ? 'MEASURED' : 'PARTIAL';
    const c: CategoryCoverage = { count: rows.length, measured, unmeasured: rows.length - measured, failed, status,
      targetMin, coveragePct: Math.min(100, 100 * measured / targetMin), bestMultiplier: gains.length ? Math.max(...gains) : null,
      regressions: changes(snap, refs, category) };
    reports[category] = c;
    const item = target(category, c, rows);
    if (item) ranked.push(item);
  }
  const unmeasuredCategories = categoryIds.filter(id => reports[id]?.measured === 0);
  const ordered = ranked.toSorted((a, b) => a.priority - b.priority || b.weight - a.weight || (a.category < b.category ? -1 : 1));
  const ref = (s: Snapshot | undefined) => s ? { version: s.version, sha: s.sha, timestamp: s.timestamp } : null;
  return { schema: 'siso.bench-coverage/2', current: ref(snap), previous: ref(previous), baseline: ref(baseline),
    categories: reports, comparisons, unmeasuredCategories,
    top5: ordered.slice(0, 5).map(({ category, probe, kind, message }) => ({ category, probe, kind, message })) };
}
