// The classes of failure that are nobody's in particular: how a scar's title gives one away, and a rule for those a rule can catch.
// Order counts: the first class whose words are in the title is taken, so the narrow ones come first.
import { BOUNDARY_CLASSES } from '../screen-check/boundary-contract/index.ts';
import { RESILIENCE_CATALOG } from '../contract/resilience/index.ts';

/** An ast-grep rule with the examples that prove it. */
export interface RuleSpec {
  readonly pattern: string;
  readonly message: string;
  readonly bad: readonly string[];
  readonly good: readonly string[];
}
export interface UniversalClass { readonly id: string; readonly title: RegExp; readonly rule?: RuleSpec }

export const UNIVERSAL_CLASSES: readonly UniversalClass[] = [
  {
    id: 'refusal-disarmed-by-loopback',
    title: /\b(?:refus|reject)\w*\b.*\b(?:loopback|local bytes|reset the (?:count|breaker))|\brefused key\b.*\b(?:forever|hammer|retr)/i,
  },
  {
    id: 'false-flowing',
    title: /\b(?:shown|reported|said|marked)\b.*\b(?:live|flowing|healthy)\b.*\b(?:no|without|dead|before)\b.*\b(?:upstream|remote|bytes)/i,
  },
  { id: 'stale-socket-teardown', title: /\b(?:stale|old|late)\b.*\b(?:socket|connection|close)\b.*\b(?:newer|new|current|clobber|kill)/i },
  {
    id: 'unbounded-egress-buffer',
    title: /\b(?:unbounded|out of memory|oom|backpressure)\b.*\b(?:buffer|socket|egress|relay|write)|\bbuffer\w*\b.*\b(?:unbounded|out of memory|oom)\b/i,
  },
  { id: 'fallback-on-refusal', title: /\b(?:fallback|full page|browser)\b.*\b(?:rate.?limit|429|signed.?out|challenge|captcha)/i },
  {
    id: 'one-shot-auto-retry',
    title: /\b(?:duplicate|twice|double)\b.*\b(?:send|sent|post|charge|message|write|payment)|\b(?:sent|posted|charged|written) twice\b/i,
  },
  { id: 'guest-session-overwrite', title: /\b(?:guest|signed.?out|logged.?out)\b.*\b(?:overw|replac|clobber)\w*\b/i },
  { id: 'auth-cookie-truncated', title: /\bcookies?\b.*\b(?:cap|limit|truncat|dropped|cut)/i },
  { id: 'false-retry-copy', title: /\b(?:says?|said|shows?|showed|copy|text)\b.*\b(?:retr(?:y|ies)|wait a minute)\b/i },
  { id: 'missing-ui-remedy', title: /\b(?:alert|error)\b.*\b(?:no|without|missing)\b.*\b(?:remedy|next step|ui)\b/i },
  { id: 'unsafe-user-copy', title: /\b(?:user|customer)s?\b.*\b(?:saw|sees?|shown|reads?)\b.*\b(?:stack|raw|url|http|internal)/i },
  { id: 'shadow-error-parser', title: /\b(?:second|shadow|duplicate)\b.*\bparser\b|\bpars\w+\b.*\berror (?:text|message)/i },
  { id: 'handrolled-retry-loop', title: /\bretry (?:loop|storm)\b/i },
  { id: 'unbounded-fetch-no-timeout', title: /\b(?:fetch|request)\b.*\b(?:no|without|missing)\b.*\btimeout\b/i },
  { id: 'fetch-status-unread', title: /\b(?:fetch|response)\b.*\bstatus\b.*\b(?:unread|unchecked|ignored|never)/i },
  { id: 'window-message-no-origin', title: /\bpostmessage\b|\bmessage\b.*\borigin\b.*\b(?:unchecked|missing|no)/i },
  { id: 'catch-returns-success', title: /\bcatch\b.*\b(?:returns?|reports?)\b.*\b(?:success|ok|true)\b/i },
  { id: 'empty-catch', title: /\b(?:swallow|empty catch)/i },
  {
    // Only the process-wide switch: one pattern cannot find `rejectUnauthorized: false` at every place in an options object.
    id: 'tls-env-check-disabled', title: /\bNODE_TLS_REJECT_UNAUTHORIZED\b|\b(?:tls|certificate)\b.*\b(?:whole process|process-wide|by env)/i,
    rule: {
      pattern: 'process.env.NODE_TLS_REJECT_UNAUTHORIZED = $VALUE',
      message: 'This turns the certificate check off for the whole process: anyone on the way can answer as any server. Pass the right `ca` to the one client.',
      bad: ["process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';", 'process.env.NODE_TLS_REJECT_UNAUTHORIZED = off;'],
      good: ['const checks = process.env.NODE_TLS_REJECT_UNAUTHORIZED;', 'new https.Agent({ ca });'],
    },
  },
  {
    id: 'async-foreach-dropped', title: /\bforeach\b.*\basync|\basync\b.*\bforeach\b/i,
    rule: {
      pattern: '$LIST.forEach(async ($$$ARGS) => { $$$BODY })',
      message: 'forEach does not wait for an async callback, and its errors go nowhere. Use a for-of loop with await, or a bounded map.',
      bad: ['rows.forEach(async (row) => { await save(row); });', 'rows.forEach(async (row, i) => { await save(row, i); });'],
      good: ['for (const row of rows) await save(row);', 'rows.forEach((row) => { count(row); });'],
    },
  },
  {
    id: 'interval-overlaps-itself', title: /\b(?:interval|poll(?:er|ing)?|timer)\b.*\b(?:overlap|pile|stack|concurrent)/i,
    rule: {
      pattern: 'setInterval(async ($$$ARGS) => { $$$BODY }, $$$REST)',
      message: 'setInterval starts the next run while a slow one is still going. Await the work, then set the next timer.',
      bad: ['setInterval(async () => { await poll(); }, 1000);'],
      good: ['setInterval(() => { tick(); }, 1000);', 'setTimeout(async () => { await poll(); }, 1000);'],
    },
  },
  {
    id: 'tmpfs-staging-overflow',
    title: /\b(?:tmpfs|ramdisk|staging)\b.*\b(?:overflow|full|exhaust\w*|enospc|spill|oom)|\b\/tmp\b.*\b(?:overflow|exhaust\w*|enospc)\b/i,
  },
  {
    id: 'silent-alert-channel',
    title: /\b(?:alert|pager|notif(?:y|ication)|alarm)\b.*\b(?:silent|zero subscribers?|0 subscribers?|no subscribers?|unrouted|blackhole|dropped)\b/i,
  },
  {
    id: 'webhook-missing-signature',
    title: /\bwebhook\b.*\b(?:no|without|missing|unverified|unchecked|skip\w*)\b.*\b(?:sig(?:nature)?|hmac|mac|verif\w*)\b/i,
  },
  {
    id: 'bulk-synthetic-burst',
    title: /\b(?:bulk|synthetic|backfill)\b.*\b(?:burst|import|load|cluster|duplicate|corrupt\w*|rollup)|\bidentical.?timestamp\b.*\b(?:cluster|burst|bulk)\b/i,
  },
  {
    id: 'unmapped-test-egress',
    title: new RegExp(
      String.raw`\b(?:unmapped|accidental|live|external)\b.*\b(?:egress|network|http|fetch|tls)\b.*\b(?:test|drill|sandbox)`
      + '|'
      + String.raw`\btests?\b.*\b(?:live|external|unmapped)\b.*\b(?:egress|network|call|request)\b`,
      'i',
    ),
  },
  {
    id: 'stale-offboard-session',
    title: /\b(?:stale|offboard\w*|revoked|deprovision\w*|terminated)\b.*\b(?:session|token|cookie|access)\b/i,
  },
  {
    id: 'shared-env-secret',
    title: new RegExp(
      String.raw`\b(?:shared|leaked|cross.?tenant|global)\b.*\b(?:env|environment)\b.*\b(?:secret|key|token|cred\w*)`
      + '|'
      + String.raw`\b(?:secret|key|token)\b.*\b(?:shared|leaked)\b.*\b(?:env|dotenv|process\.env)\b`,
      'i',
    ),
  },
  {
    id: 'oom-slice-collision',
    title: /\b(?:oom|out of memory|memory limit|cgroup|slice)\b.*\b(?:collision|contend\w*|contention|starv\w*|evict\w*|co-?located|neighbor)\b/i,
  },
  {
    id: 'cache-key-runtime-dir',
    title: new RegExp(
      String.raw`\b(?:cache.?key|poison\w*)\b.*\b(?:xdg_runtime_dir|runtime.?dir|tmpdir|ephemeral|socket.?path)`
      + '|'
      + String.raw`\bxdg_runtime_dir\b.*\b(?:cache|poison\w*|invalidat\w*)\b`,
      'i',
    ),
  },
  {
    id: 'deleted-file-ci-blindspot',
    title: /\b(?:deleted?|removed?)\b.*\b(?:file|path|module|import)\b.*\b(?:skip\w*|blindspot|missed|ci|impact|test\s+(?:graph|select\w*))\b/i,
  },
  {
    id: 'non-import-ci-blindspot',
    title: /\b(?:non.?import|css|sql|manifest|asset|registry)\b.*\b(?:skip\w*|blindspot|missed|ci|impact|test\s+(?:graph|select\w*))\b/i,
  },
  {
    id: 'rename-diff-blindspot',
    title: /\b(?:git\s+)?rename\b.*\b(?:drop\w*|skip\w*|miss\w*|old path|blindspot|test\s+select\w*)\b/i,
  },
  {
    id: 'redundant-test-bloat',
    title: /\b(?:redundant|zero.?unique|duplicate)\b.*\b(?:test|suite)\b.*\b(?:bloat|slow|prune|value|coverage)\b/i,
  },
];

/** A primitive that answers a class: use it, and no new rule is needed. */
export interface Primitive { readonly module: string; readonly cli?: string; readonly classes: readonly string[] }
export const PRIMITIVES: readonly Primitive[] = [
  ...RESILIENCE_CATALOG,
  { module: 'packages/screen-check/boundary-contract/index.ts', classes: BOUNDARY_CLASSES },
  {
    module: 'packages/truth/egress-trap.ts',
    cli: 'packages/truth/bin/siso-egress-trap.ts',
    classes: ['unmapped-test-egress'],
  },
  {
    module: 'packages/deploy/bin/egress-trap.ts',
    classes: ['unmapped-test-egress'],
  },
  {
    module: 'packages/db/bulk-anomaly-check.ts',
    cli: 'packages/db/bin/siso-bulk-anomaly.ts',
    classes: ['bulk-synthetic-burst'],
  },
  {
    module: 'packages/ci/impact-extended.ts',
    cli: 'packages/ci/bin/siso-impact-extended.ts',
    classes: ['deleted-file-ci-blindspot', 'non-import-ci-blindspot', 'rename-diff-blindspot'],
  },
  {
    module: 'packages/testloop/test-value.ts',
    cli: 'packages/testloop/bin/siso-test-value.ts',
    classes: ['redundant-test-bloat'],
  },
  {
    module: 'packages/security-os/index.ts',
    cli: 'packages/security-os/bin/siso-security.ts',
    classes: ['webhook-missing-signature', 'shared-env-secret'],
  },
  {
    module: 'packages/comms-gate/index.ts',
    cli: 'packages/comms-gate/bin/siso-comms-gate.ts',
    classes: ['silent-alert-channel'],
  },
];
