// Cross-Fleet Scar Vaccine Registry & Self-Testing Runner:
// Turns any production scar from one Business OS into a portable regression check verified by
// a mandatory failing broken-fixture self-test (no gate ships without proving it can fail).
export interface ScarVaccine<TState = unknown> {
  readonly id: string;
  readonly scarOrigin: string;
  readonly invariant: string;
  readonly brokenFixture: TState;
  readonly fixedFixture: TState;
  readonly check: (state: TState) => { readonly ok: boolean; readonly detail?: string };
}

export interface VaccineAuditRow {
  readonly id: string;
  readonly selfTestPassed: boolean;
  readonly targetPassed: boolean;
  readonly detail: string;
}

export interface VaccineSuiteReport {
  readonly schema: 'bedrock.vaccines/1';
  readonly total: number;
  readonly selfTestsPassed: number;
  readonly targetPassed: number;
  readonly ok: boolean;
  readonly rows: readonly VaccineAuditRow[];
}

export function runVaccineSuite<TState>(vaccines: readonly ScarVaccine<TState>[], targetState: TState): VaccineSuiteReport {
  const rows: VaccineAuditRow[] = [];
  for (const v of vaccines) {
    const broken = v.check(v.brokenFixture);
    const fixed = v.check(v.fixedFixture);
    const selfTestPassed = !broken.ok && fixed.ok;
    if (!selfTestPassed) {
      rows.push({
        id: v.id,
        selfTestPassed: false,
        targetPassed: false,
        detail: `VACCINE_SELF_TEST_FAILED: broken.ok=${String(broken.ok)} fixed.ok=${String(fixed.ok)}`,
      });
      continue;
    }
    const target = v.check(targetState);
    rows.push({
      id: v.id,
      selfTestPassed: true,
      targetPassed: target.ok,
      detail: target.ok ? 'immune' : target.detail ?? `violated ${v.invariant}`,
    });
  }
  const selfTestsPassed = rows.filter((r) => r.selfTestPassed).length;
  const targetPassed = rows.filter((r) => r.targetPassed).length;
  return {
    schema: 'bedrock.vaccines/1',
    total: rows.length,
    selfTestsPassed,
    targetPassed,
    ok: rows.length > 0 && selfTestsPassed === rows.length && targetPassed === rows.length,
    rows,
  };
}
