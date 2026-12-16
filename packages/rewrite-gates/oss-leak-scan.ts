// oss-leak-scan: a strict hygiene scan for code leaving a private repo as an MIT contribution. It refuses personal home
// paths, email addresses, non-reserved domains and URLs, routable IPv4 addresses, credential shapes, and any word on a
// private denylist. The denylist ships as SHA-256 digests of lowercased tokens, so the scanner can refuse a client or
// person name without the open-source file ever containing that name.
//
// The patterns are written so this file does not match itself; the self-test scans this whole folder, scanner included.
import { createHash } from 'node:crypto';
import { listFiles, readTree } from './fs-walk.ts';
import { finding, report } from './types.ts';
import type { Finding, GateReport } from './types.ts';

const GATE = 'oss-leak-scan';

/** SHA-256 of private tokens (client, brand, vendor and person names). Plain text never ships. */
export const DENYLIST_SHA256: readonly string[] = [
  'a4e63bcacf6c172ad84f9f4523c8f1acaf33676fa76d3258c67b7e7bbf16d777',
  'b4d12fd13496c07076b72e3848afbedb7d67f9c3469e2d1adf919bacab5af91e',
  '0807948e9b2b475de9a2987976b8bfda175265fbbd495a02be298eef26643675',
  '687b447cee878b1f4e6c655ed606a593229bc7351b43daef7297b798aaa2ba88',
  'd46302c0388a04f542f3b353870ac1c2a54595aa03bb2693872c4d82353ef7d5',
  'b253eb050902671d7355f82e97d6ae0630896fe3973d4b9b3466490abe171212',
  '5a17c87d7d2e826c165a8533f40bc9236c425e4b35a857219edf3623aae802cc',
  '36875f114b36084cdd0728b921e3c66d4f9e90e460ced9ebe7b8f5e16b44d83a',
  'd516dbecbf6a8cb4d28185bdd60f8faf9c0ceb8e8eabfb987206795e87281310',
  '82757179327438da8e41f5ec0e9af8b703a596e568e123045760520799ef196f',
  '740e6c7ada846318351a878823c41736e166609eab2a36aa121079bfeed47454',
  '7c6b78df85da8effffe201bda0203c7091829aef71a73e3c9f17ae4d3af454c7',
  '04ded575ba1da9aa24daa22aedade66d1f3a87df59ab026f75a6ff5573597feb',
  'a428344b2787c46d0b8184f6b641993ea80995355cf79c2c41bbe02fb453b104',
  '033450720d73012409b2754804d6f80d40cf7ab340ba11ff82a1a65e31905c84',
  'd4f7187a564a71a2c4cb001fbcd7ccbc77a0314c50e747cb128c28fbe0cfdf57',
  '85db8bd862e1d7b38ddc7383a61ed787b1007854326bc11dca12b0edf452eb60',
  '6e694fa311f9c8bb32d1717a6e77193236069586853c2443e377ef111d8ffe2d',
  '6f9edcd3408cbda14a837e6a44fc5b7f64ccc9a2477c1498fcb13c777ffb9605',
  '1ff69c405a41cda970cf36c6c8192247650ea952227fa1df8048e707bf7e8d7a',
  '707a3c64c7c00e52ae880442b769029d2d1328a29941df71c53332d153f87820',
];

/** Hosts reserved for documentation and tests (RFC 2606 / RFC 6761). */
const RESERVED_HOST = /(?:^|\.)(?:example\.(?:com|net|org)|localhost|[a-z0-9-]+\.(?:example|test|invalid|localhost))$/;
const SAFE_IPS: readonly RegExp[] = [/^127\./, /^0\.0\.0\.0$/, /^192\.0\.2\./, /^198\.51\.100\./, /^203\.0\.113\./, /^255\.255\./];

interface Pattern {
  readonly code: string;
  readonly pattern: RegExp;
  readonly keep?: (match: string) => boolean;
}

const PATTERNS: readonly Pattern[] = [
  { code: 'PERSONAL_PATH', pattern: /(?:^|[\s'"`(=:])(?:\/(?:Users|home)\/[A-Za-z0-9._-]+|[A-Z]:\\Users\\[A-Za-z0-9._-]+)/g },
  { code: 'EMAIL', pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g },
  { code: 'URL', pattern: /\b(?:https?|wss?|ftp):\/\/([A-Za-z0-9.-]+)/g, keep: (host) => !RESERVED_HOST.test(host.toLowerCase()) },
  {
    code: 'DOMAIN',
    pattern: /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|ai|cloud|co\.uk|xyz)\b/g,
    keep: (host) => !RESERVED_HOST.test(host),
  },
  {
    code: 'IPV4',
    pattern: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g,
    keep: (ip) => !SAFE_IPS.some((p) => p.test(ip)),
  },
  { code: 'SECRET_PRIVATE_KEY', pattern: /-{5}BEGIN [A-Z ]*PRIVATE KEY-{5}/g },
  {
    code: 'SECRET_TOKEN',
    pattern: new RegExp(
      String.raw`\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|\bsk-[A-Za-z0-9_-]{20,}`
      + String.raw`|\bgh[pousr]_[A-Za-z0-9]{30,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b`,
      'g',
    ),
  },
  { code: 'SECRET_JWT', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  {
    code: 'SECRET_ASSIGNMENT',
    pattern: /\b(?:api[_-]?key|secret|token|passw(?:or)?d|auth)\s*[:=]\s*['"]([^'"\s]{16,})['"]/gi,
    keep: (value) => /\d/.test(value) && /[A-Za-z]/.test(value),
  },
];

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Lowercased word tokens, camelCase split, diacritics folded, so "BrandName" and "brand-name" both tokenize. */
export function tokens(text: string): string[] {
  const folded = text.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/([a-z])([A-Z])/g, '$1 $2');
  return folded.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1);
}

export interface LeakScanOptions {
  /** Extra denylist digests (sha256 of lowercased tokens). */
  readonly extraDenylist?: readonly string[];
}

/** Scans one text; `subject` names it in findings. Filenames are scanned as text too. */
export function scanText(subject: string, text: string, options: LeakScanOptions = {}): Finding[] {
  const deny = new Set([...DENYLIST_SHA256, ...(options.extraDenylist ?? [])]);
  const findings: Finding[] = [];
  for (const [index, line] of text.split('\n').entries()) {
    const at = `${subject}:${index + 1}`;
    for (const p of PATTERNS) {
      for (const m of line.matchAll(p.pattern)) {
        const value = m[1] ?? m[0];
        if (p.keep === undefined || p.keep(value)) {
          findings.push(finding(GATE, p.code, 'hard', at, `${p.code.toLowerCase()} leak (${value.length} chars, value withheld)`));
        }
      }
    }
    const hits = new Set(tokens(line).filter((t) => deny.has(sha256(t))));
    for (const t of hits) findings.push(finding(GATE, 'DENYLISTED_NAME', 'hard', at, `denylisted token #${sha256(t).slice(0, 8)}`));
  }
  return findings;
}

/** Scans every file under `dir` (contents and relative names). */
export function scanDirectory(dir: string, options: LeakScanOptions = {}): GateReport {
  const tree = readTree(dir);
  const findings: Finding[] = [];
  for (const [path, text] of tree) {
    findings.push(...scanText(`(name) ${path}`, path, options));
    findings.push(...scanText(path, text, options));
  }
  return report(GATE, findings, { files: listFiles(dir).length });
}
