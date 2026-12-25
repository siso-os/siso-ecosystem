// Pure planted-defect negative controls and siso.cast-abi/1 metadata for siso-ui-gate.
import samples from "./self-test.json" with { type: "json" };
import { scanSource } from "./ui-bank-gate.core.ts";
import type { RuleId } from "./ui-bank-gate.core.ts";

export type GateSelfTestCase = {
  readonly id: string;
  readonly expectedRule: RuleId;
  readonly file: string;
  readonly source: string;
};

export type GateSelfTestReport = {
  readonly schema: "siso.ui-gate-selftest/1";
  readonly ok: boolean;
  readonly exitCode: 0 | 1;
  readonly checked: number;
  readonly caught: number;
  readonly cleanPassed: boolean;
  readonly failures: readonly string[];
  readonly tokens: 0;
  readonly costUsd: 0;
};

export const UI_GATE_CAST_SCHEMA = {
  schema: "siso.cast-abi/1",
  id: "siso-ui-gate",
  tier: "T0-cantrip",
  rules: "UIB-01..33",
  description: "Deterministic zero-token UI anti-rewrite, anti-AI-slop, anti-template, accessibility, copy, forms, and XSS/tabnabbing gate.",
  flags: [
    { name: "--json", type: "boolean", description: "Emit strict JSON report to stdout." },
    { name: "--dry-run", type: "boolean", description: "Scan without writing .siso/ui-bank-gaps.jsonl even when --emit-gaps is set." },
    { name: "--schema", type: "boolean", description: "Emit siso.cast-abi/1 descriptor and exit 0." },
    { name: "--self-test", type: "boolean", description: "Run planted-defect negative controls and exit 0 iff all bite." },
    { name: "--repo-id", type: "string", description: "Repository identifier attached to GapReceipts." },
    { name: "--emit-gaps", type: "string", description: "Workspace root for sealed .siso/ui-bank-gaps.jsonl receipts." },
    { name: "--theme", type: "string", description: "Explicit theme axis (light | dark) attached to gate output." },
  ],
  exitCodes: { "0": "clean-or-selftest-pass", "1": "findings-or-selftest-fail", "2": "usage-error" },
  tokens: 0,
  costUsd: 0,
} as const;

// Keep sample markup in data so a scan of the gate itself finds no planted defects.
const planted = (id: keyof typeof samples, expectedRule: RuleId, file: string): GateSelfTestCase =>
  ({ id, expectedRule, file, source: samples[id] });

const PLANTED_DEFECTS: readonly GateSelfTestCase[] = [
  planted("float-money", "UIB-03", "views/payout.tsx"),
  planted("zero-scale", "UIB-16", "views/pop.css"),
  planted("slop-gradient", "UIB-20", "views/hero.tsx"),
  planted("slop-copy", "UIB-24", "views/copy.tsx"),
  planted("viewport-100vh", "UIB-26", "views/shell.css"),
  planted("positive-tabindex", "UIB-27", "views/nav.tsx"),
  planted("missing-img-alt", "UIB-28", "views/avatar.tsx"),
  planted("unlabelled-icon-btn", "UIB-28", "views/close.tsx"),
  planted("raw-html-xss", "UIB-29", "views/bio.tsx"),
  planted("unsafe-blank-link", "UIB-30", "views/ext.tsx"),
  planted("scaffold-copy", "UIB-31", "views/preview.html"),
  planted("bare-error-code", "UIB-32", "views/error.tsx"),
  planted("missing-autocomplete", "UIB-33", "views/form.tsx"),
];

const CLEAN_CONTROL = {
  file: "views/clean.tsx",
  source: [
    "export const Card = () => (",
    '  <section style={{ minHeight: "100dvh" }}>',
    '    <img src="/logo.svg" alt="Northwind Studio" />',
    '    <button type="button" aria-label="Close panel"><svg><path d="M0 0" /></svg></button>',
    '    <a href="https://example.com" target="_blank" rel="noopener noreferrer">Docs</a>',
    "  </section>",
    ");",
  ].join("\n"),
} as const;

export function runGateSelfTest(): GateSelfTestReport {
  const failures: string[] = [];
  let caught = 0;
  for (const tc of PLANTED_DEFECTS) {
    const res = scanSource(tc.file, tc.source, "self-test");
    if (res.findings.some((f) => f.rule === tc.expectedRule)) {
      caught += 1;
    } else {
      failures.push(`planted defect "${tc.id}" missed expected ${tc.expectedRule}`);
    }
  }
  const cleanRes = scanSource(CLEAN_CONTROL.file, CLEAN_CONTROL.source, "self-test");
  const cleanPassed = cleanRes.findings.length === 0;
  if (!cleanPassed) {
    failures.push(`clean control emitted ${cleanRes.findings.length} unexpected finding(s): ${cleanRes.findings.map((f) => f.rule).join(",")}`);
  }
  const ok = caught === PLANTED_DEFECTS.length && cleanPassed;
  return {
    schema: "siso.ui-gate-selftest/1",
    ok,
    exitCode: ok ? 0 : 1,
    checked: PLANTED_DEFECTS.length,
    caught,
    cleanPassed,
    failures,
    tokens: 0,
    costUsd: 0,
  };
}
