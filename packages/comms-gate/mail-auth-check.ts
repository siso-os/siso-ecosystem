// Deterministic offline validator for email authentication DNS/config fixtures:
// SPF (RFC 7208), DKIM (RFC 6376 / 8301), DMARC (RFC 7489), RFC 8058 List-Unsubscribe-Post, MTA-STS (RFC 8461), BIMI.
import { finding } from './finding.ts';
import type { Finding } from './finding.ts';

export type DomainPurpose = 'transactional' | 'bulk' | 'marketing' | 'parked';

export interface SpfConfig {
  readonly record: string;
  /** Optional offline map of included/redirected domain -> TXT SPF record for lookup-chain counting. */
  readonly includeRecords?: Readonly<Record<string, string>>;
}

export interface DkimRecord {
  readonly selector: string;
  readonly keyBits: number;
  readonly algorithm?: string;
  readonly publicKeyPresent: boolean;
}

export interface DmarcConfig {
  readonly record: string;
}

export interface MailHeaders {
  readonly listUnsubscribe?: string;
  readonly listUnsubscribePost?: string;
}

export interface MtaStsConfig {
  readonly id: string;
  readonly mode: 'enforce' | 'testing' | 'none';
  readonly maxAgeSeconds: number;
  readonly mx: readonly string[];
}

export interface BimiConfig {
  readonly record: string;
}

export interface MailAuthFixture {
  readonly domain: string;
  readonly purpose: DomainPurpose;
  readonly spf?: SpfConfig;
  readonly dkim?: readonly DkimRecord[];
  readonly dmarc?: DmarcConfig;
  readonly headers?: MailHeaders;
  readonly mtaSts?: MtaStsConfig;
  readonly bimi?: BimiConfig;
}

export interface SpfLookupAnalysis {
  readonly lookups: number;
  readonly cycle: boolean;
  readonly unresolved: readonly string[];
  readonly hasTerminalAll: boolean;
}

const SPF_MAX_DNS_LOOKUPS = 10;
const DKIM_MIN_RSA_BITS = 2048;
const MTA_STS_MIN_MAX_AGE_SECONDS = 86_400;
const DNS_MECHANISM = /^(?:[+\-~?])?(include|a|mx|ptr|exists)(?:[:/].*)?$/i;
const REDIRECT_MODIFIER = /^redirect=(.+)$/i;
const ALL_MECHANISM = /^([+\-~?])?all$/i;
const ONE_CLICK_VALUE = /^List-Unsubscribe\s*=\s*One-Click$/i;

function parseTagList(record: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const rawPart of record.split(';')) {
    const part = rawPart.trim();
    if (part.length === 0) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const val = part.slice(eq + 1).trim();
    if (!tags.has(key)) tags.set(key, val);
  }
  return tags;
}

/** Counts DNS-querying SPF mechanisms recursively across offline include/redirect fixtures (RFC 7208 section 4.6.4). */
export function countSpfLookups(spf: SpfConfig, rootDomain = '<root>'): SpfLookupAnalysis {
  const includes = spf.includeRecords ?? {};
  const unresolved: string[] = [];
  let lookups = 0;
  let cycle = false;
  let hasTerminalAll = false;

  const walk = (record: string, stack: ReadonlySet<string>): void => {
    const tokens = record.trim().split(/\s+/).filter((t) => t.length > 0);
    if (tokens.length === 0 || tokens[0]?.toLowerCase() !== 'v=spf1') return;
    let redirectTarget: string | null = null;
    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i] ?? '';
      if (ALL_MECHANISM.test(token)) {
        hasTerminalAll = true;
        continue;
      }
      const redir = REDIRECT_MODIFIER.exec(token);
      if (redir?.[1]) {
        lookups += 1;
        redirectTarget = redir[1].toLowerCase();
        continue;
      }
      const mech = DNS_MECHANISM.exec(token);
      if (!mech) continue;
      lookups += 1;
      if (mech[1]?.toLowerCase() === 'include') {
        const target = token.slice(token.indexOf(':') + 1).toLowerCase();
        if (target.length === 0) continue;
        if (stack.has(target)) {
          cycle = true;
          continue;
        }
        const child = includes[target];
        if (child === undefined) {
          unresolved.push(target);
        } else {
          const nextStack = new Set(stack);
          nextStack.add(target);
          walk(child, nextStack);
        }
      }
    }
    if (redirectTarget !== null) {
      if (stack.has(redirectTarget)) {
        cycle = true;
      } else {
        const child = includes[redirectTarget];
        if (child === undefined) {
          unresolved.push(redirectTarget);
        } else {
          const nextStack = new Set(stack);
          nextStack.add(redirectTarget);
          walk(child, nextStack);
        }
      }
    }
  };

  walk(spf.record, new Set([rootDomain.toLowerCase()]));
  return { lookups, cycle, unresolved, hasTerminalAll };
}

export function checkSpf(domain: string, spf: SpfConfig | undefined, purpose: DomainPurpose): Finding[] {
  const at = `${domain}.spf`;
  if (spf === undefined || spf.record.trim().length === 0) {
    return [finding('comms/spf-missing', at, `Domain ${domain} has no SPF record.`, 'Publish a v=spf1 record ending in -all or ~all.')];
  }
  const out: Finding[] = [];
  const tokens = spf.record.trim().split(/\s+/).filter((t) => t.length > 0);
  if (tokens[0]?.toLowerCase() !== 'v=spf1') {
    out.push(finding('comms/spf-version', at, `SPF record for ${domain} must start with "v=spf1".`, 'Prefix the TXT record with v=spf1.'));
    return out;
  }

  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i] ?? '';
    const allMatch = ALL_MECHANISM.exec(token);
    if (allMatch) {
      const qual = allMatch[1] ?? '+';
      if (qual === '+') {
        out.push(
          finding(
            'comms/spf-plus-all',
            at,
            `SPF record for ${domain} allows any sender (${token}); fails closed against spoofing.`,
            'Replace +all/all with -all (hardfail) or ~all (softfail paired with enforcing DMARC).',
          ),
        );
      } else if (qual === '?') {
        out.push(
          finding(
            'comms/spf-neutral-all',
            at,
            `SPF record for ${domain} ends in neutral ?all, giving no sender protection.`,
            'Use -all (hardfail) or ~all.',
          ),
        );
      }
    }
    if (/^(?:[+\-~?])?ptr(?:[:/].*)?$/i.test(token)) {
      out.push(
        finding(
          'comms/spf-ptr-deprecated',
          at,
          `SPF record for ${domain} uses deprecated ptr mechanism (${token}).`,
          'Replace ptr with explicit ip4/ip6 or include mechanisms (RFC 7208 section 5.5).',
        ),
      );
    }
  }

  if (purpose === 'parked') {
    const normalized = tokens.map((t) => t.toLowerCase()).join(' ');
    if (normalized !== 'v=spf1 -all') {
      out.push(
        finding(
          'comms/spf-parked-allow',
          at,
          `Parked domain ${domain} must forbid all senders ("v=spf1 -all"), got "${spf.record.trim()}".`,
          'Set SPF to "v=spf1 -all" on non-sending domains.',
        ),
      );
    }
  }

  const analysis = countSpfLookups(spf, domain);
  if (analysis.cycle) {
    out.push(
      finding(
        'comms/spf-cycle',
        at,
        `SPF include/redirect chain for ${domain} contains a cycle.`,
        'Remove circular include/redirect references from SPF records.',
      ),
    );
  }
  if (analysis.lookups > SPF_MAX_DNS_LOOKUPS) {
    out.push(
      finding(
        'comms/spf-lookup-limit',
        at,
        `SPF chain for ${domain} requires ${analysis.lookups} DNS lookups (RFC 7208 limit is ${SPF_MAX_DNS_LOOKUPS}); causes PermError.`,
        'Flatten or prune SPF includes so total DNS lookups stay <= 10.',
      ),
    );
  }
  if (!analysis.hasTerminalAll) {
    out.push(
      finding(
        'comms/spf-no-all',
        at,
        `SPF record for ${domain} has no terminal all mechanism.`,
        'End the SPF record with -all (or ~all).',
      ),
    );
  }
  return out;
}

export function checkDkim(domain: string, records: readonly DkimRecord[] | undefined, purpose: DomainPurpose): Finding[] {
  const at = `${domain}.dkim`;
  if (purpose === 'parked') return [];
  if (records === undefined || records.length === 0) {
    return [
      finding(
        'comms/dkim-missing',
        at,
        `Sending domain ${domain} has no DKIM signing keys configured.`,
        'Configure at least one active 2048-bit RSA or Ed25519 DKIM selector.',
      ),
    ];
  }
  const out: Finding[] = [];
  for (const rec of records) {
    const recAt = `${at}.${rec.selector}`;
    if (rec.selector.trim().length === 0) {
      out.push(finding('comms/dkim-empty-selector', at, `DKIM entry on ${domain} has an empty selector.`, 'Set a valid DKIM selector name.'));
    }
    if (!rec.publicKeyPresent) {
      out.push(
        finding(
          'comms/dkim-empty-key',
          recAt,
          `DKIM selector "${rec.selector}" on ${domain} has no public key (revoked or missing p= tag).`,
          'Publish a valid public key or remove the inactive selector from active signing.',
        ),
      );
    }
    const alg = (rec.algorithm ?? 'rsa-sha256').toLowerCase();
    if (alg.includes('sha1')) {
      out.push(
        finding(
          'comms/dkim-weak-alg',
          recAt,
          `DKIM selector "${rec.selector}" on ${domain} uses weak algorithm "${alg}".`,
          'Sign with rsa-sha256 or ed25519-sha256 (RFC 8301).',
        ),
      );
    }
    const isEd25519 = alg.includes('ed25519');
    if (!isEd25519 && rec.keyBits < DKIM_MIN_RSA_BITS) {
      out.push(
        finding(
          'comms/dkim-weak-key',
          recAt,
          `DKIM selector "${rec.selector}" on ${domain} has ${rec.keyBits}-bit key (minimum is ${DKIM_MIN_RSA_BITS} bits).`,
          'Rotate the DKIM key to at least 2048-bit RSA (or Ed25519).',
        ),
      );
    }
  }
  return out;
}

export function checkDmarc(domain: string, dmarc: DmarcConfig | undefined, purpose: DomainPurpose): Finding[] {
  const at = `${domain}.dmarc`;
  if (dmarc === undefined || dmarc.record.trim().length === 0) {
    return [
      finding(
        'comms/dmarc-missing',
        at,
        `Domain ${domain} has no DMARC TXT record.`,
        'Publish _dmarc TXT record with v=DMARC1; p=reject (or p=quarantine) and rua=.',
      ),
    ];
  }
  const out: Finding[] = [];
  const trimmed = dmarc.record.trim();
  if (!/^v\s*=\s*DMARC1\b/i.test(trimmed)) {
    out.push(finding('comms/dmarc-version', at, `DMARC record for ${domain} must begin with "v=DMARC1".`, 'Prefix the record with v=DMARC1;.'));
    return out;
  }
  const tags = parseTagList(trimmed);
  const policy = tags.get('p')?.toLowerCase();
  if (policy !== 'none' && policy !== 'quarantine' && policy !== 'reject') {
    out.push(
      finding(
        'comms/dmarc-policy-invalid',
        at,
        `DMARC record for ${domain} has missing or invalid policy tag p=${policy ?? '<missing>'}.`,
        'Set p=quarantine or p=reject.',
      ),
    );
  } else if (policy === 'none' && (purpose === 'transactional' || purpose === 'parked')) {
    out.push(
      finding(
        'comms/dmarc-policy-none',
        at,
        `DMARC policy is p=none on ${purpose} domain ${domain}; spoofed mail is still delivered.`,
        'Enforce p=quarantine or p=reject with pct=100.',
      ),
    );
  }

  const sp = tags.get('sp')?.toLowerCase();
  if (sp !== undefined) {
    if (sp !== 'none' && sp !== 'quarantine' && sp !== 'reject') {
      out.push(finding('comms/dmarc-sp-invalid', at, `DMARC subdomain policy sp=${sp} on ${domain} is invalid.`, 'Set sp=quarantine or sp=reject.'));
    } else if (sp === 'none' && (purpose === 'transactional' || purpose === 'parked')) {
      out.push(
        finding(
          'comms/dmarc-subdomain-none',
          at,
          `DMARC subdomain policy sp=none on ${purpose} domain ${domain} allows subdomain spoofing.`,
          'Set sp=quarantine or sp=reject (or omit sp so subdomains inherit p=).',
        ),
      );
    }
  }

  const pctRaw = tags.get('pct');
  if (pctRaw !== undefined) {
    const pct = Number(pctRaw);
    if (!Number.isInteger(pct) || pct < 0 || pct > 100) {
      out.push(finding('comms/dmarc-pct-invalid', at, `DMARC pct=${pctRaw} on ${domain} is not an integer in 0..100.`, 'Set pct=100.'));
    } else if (pct < 100 && (purpose === 'transactional' || purpose === 'parked')) {
      out.push(
        finding(
          'comms/dmarc-partial-pct',
          at,
          `DMARC enforcement on ${purpose} domain ${domain} only covers pct=${pct}% of messages.`,
          'Raise DMARC pct to 100 for full enforcement.',
        ),
      );
    }
  }

  const rua = tags.get('rua');
  if (rua === undefined || !/mailto:/i.test(rua)) {
    out.push(
      finding(
        'comms/dmarc-missing-rua',
        at,
        `DMARC record for ${domain} has no aggregate report destination (rua=mailto:...).`,
        'Add rua=mailto:dmarc@<domain> so authentication failures are observed.',
      ),
    );
  }
  return out;
}

export function checkListUnsubscribe(domain: string, headers: MailHeaders | undefined, purpose: DomainPurpose): Finding[] {
  if (purpose !== 'bulk' && purpose !== 'marketing') return [];
  const at = `${domain}.headers`;
  const out: Finding[] = [];
  const unsub = headers?.listUnsubscribe?.trim() ?? '';
  const unsubPost = headers?.listUnsubscribePost?.trim() ?? '';

  if (unsub.length === 0) {
    out.push(
      finding(
        'comms/unsub-missing',
        at,
        `${purpose} mail on ${domain} is missing a List-Unsubscribe header.`,
        'Add List-Unsubscribe: <https://...> and List-Unsubscribe-Post: List-Unsubscribe=One-Click (RFC 8058).',
      ),
    );
  } else if (!/<https:\/\/[^>\s]+>/i.test(unsub)) {
    out.push(
      finding(
        'comms/unsub-no-https',
        at,
        `List-Unsubscribe on ${domain} must include an HTTPS URI in angle brackets for RFC 8058 one-click unsubscribe.`,
        'Include an <https://...> unsubscribe endpoint in List-Unsubscribe.',
      ),
    );
  }

  if (unsubPost.length === 0 || !ONE_CLICK_VALUE.test(unsubPost)) {
    out.push(
      finding(
        'comms/unsub-post-invalid',
        at,
        `${purpose} mail on ${domain} requires "List-Unsubscribe-Post: List-Unsubscribe=One-Click" (RFC 8058).`,
        'Set List-Unsubscribe-Post header to exactly "List-Unsubscribe=One-Click".',
      ),
    );
  }
  return out;
}

export function checkMtaSts(domain: string, mtaSts: MtaStsConfig | undefined): Finding[] {
  if (mtaSts === undefined) return [];
  const at = `${domain}.mtaSts`;
  const out: Finding[] = [];
  if (mtaSts.id.trim().length === 0) {
    out.push(finding('comms/mta-sts-id', at, `MTA-STS config on ${domain} is missing a non-empty policy id.`, 'Set a versioned MTA-STS id.'));
  }
  if (mtaSts.mode === 'none') {
    out.push(
      finding(
        'comms/mta-sts-none',
        at,
        `MTA-STS mode on ${domain} is "none", disabling TLS downgrade protection.`,
        'Set MTA-STS mode to "enforce" (or "testing" during rollout).',
      ),
    );
  }
  if (mtaSts.maxAgeSeconds < MTA_STS_MIN_MAX_AGE_SECONDS) {
    out.push(
      finding(
        'comms/mta-sts-max-age',
        at,
        `MTA-STS max_age on ${domain} is ${mtaSts.maxAgeSeconds}s (minimum recommended is ${MTA_STS_MIN_MAX_AGE_SECONDS}s).`,
        'Increase max_age to at least 86400 seconds (1 day).',
      ),
    );
  }
  if (mtaSts.mx.length === 0) {
    out.push(finding('comms/mta-sts-mx', at, `MTA-STS policy on ${domain} lists zero MX hosts.`, 'List authorized MX host patterns.'));
  }
  return out;
}

export function checkBimi(domain: string, bimi: BimiConfig | undefined, dmarc: DmarcConfig | undefined): Finding[] {
  if (bimi === undefined) return [];
  const at = `${domain}.bimi`;
  const out: Finding[] = [];
  const trimmed = bimi.record.trim();
  if (!/^v\s*=\s*BIMI1\b/i.test(trimmed)) {
    out.push(finding('comms/bimi-version', at, `BIMI record on ${domain} must begin with "v=BIMI1".`, 'Prefix the record with v=BIMI1;.'));
    return out;
  }
  const tags = parseTagList(trimmed);
  const logo = tags.get('l') ?? '';
  if (!/^https:\/\/\S+\.svg(?:\?\S*)?$/i.test(logo)) {
    out.push(
      finding(
        'comms/bimi-logo-url',
        at,
        `BIMI record on ${domain} must specify an HTTPS SVG Tiny PS logo URL (l=https://...svg).`,
        'Publish an HTTPS SVG logo URI in the BIMI l= tag.',
      ),
    );
  }
  const dmarcTags = dmarc ? parseTagList(dmarc.record) : new Map<string, string>();
  const dmarcPolicy = dmarcTags.get('p')?.toLowerCase();
  const dmarcPct = dmarcTags.get('pct') === undefined ? 100 : Number(dmarcTags.get('pct'));
  if ((dmarcPolicy !== 'quarantine' && dmarcPolicy !== 'reject') || dmarcPct !== 100) {
    out.push(
      finding(
        'comms/bimi-dmarc-unmet',
        at,
        `BIMI on ${domain} requires DMARC at p=quarantine or p=reject with pct=100.`,
        'Enforce DMARC at 100% quarantine/reject before enabling BIMI.',
      ),
    );
  }
  return out;
}

export function checkMailAuth(fixture: MailAuthFixture): Finding[] {
  return [
    ...checkSpf(fixture.domain, fixture.spf, fixture.purpose),
    ...checkDkim(fixture.domain, fixture.dkim, fixture.purpose),
    ...checkDmarc(fixture.domain, fixture.dmarc, fixture.purpose),
    ...checkListUnsubscribe(fixture.domain, fixture.headers, fixture.purpose),
    ...checkMtaSts(fixture.domain, fixture.mtaSts),
    ...checkBimi(fixture.domain, fixture.bimi, fixture.dmarc),
  ];
}
