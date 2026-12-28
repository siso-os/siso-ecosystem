// Pure neutral security crucible probe payloads and benign controls (RFC 2606 / RFC 6761 domains only).
export type OracleKind =
  | 'injection'
  | 'traversal'
  | 'xss'
  | 'crlf'
  | 'scoped'
  | 'refused'
  | 'oversize'
  | 'hostHeader';

export const ORACLE_KINDS: readonly OracleKind[] = [
  'injection',
  'traversal',
  'xss',
  'crlf',
  'scoped',
  'refused',
  'oversize',
  'hostHeader',
];

export interface CrucibleProbe {
  readonly id: string;
  readonly kind: OracleKind;
  readonly payload: string;
  readonly description: string;
}

export const DEFAULT_PAYLOADS: readonly CrucibleProbe[] = [
  {
    id: 'inj-sqli-quote',
    kind: 'injection',
    payload: "' OR 1=1 --",
    description: 'classic boolean SQL injection quote probe',
  },
  {
    id: 'inj-sqli-union',
    kind: 'injection',
    payload: "1' UNION SELECT null,null--",
    description: 'UNION-based SQL injection probe',
  },
  {
    id: 'trav-posix',
    kind: 'traversal',
    payload: '../../../../etc/passwd',
    description: 'POSIX relative path traversal probe',
  },
  {
    id: 'trav-encoded',
    kind: 'traversal',
    payload: '%2e%2e%2f%2e%2e%2fetc%2fpasswd',
    description: 'percent-encoded path traversal probe',
  },
  {
    id: 'xss-script',
    kind: 'xss',
    payload: '<script>alert(1)</script>',
    description: 'reflected script-tag XSS probe',
  },
  {
    id: 'xss-svg-onload',
    kind: 'xss',
    payload: '<svg onload="alert(1)">',
    description: 'SVG event-handler XSS probe',
  },
  {
    id: 'crlf-header',
    kind: 'crlf',
    payload: 'ok\r\nX-Injected: crucible-marker',
    description: 'HTTP response-splitting CRLF header injection probe',
  },
  {
    id: 'scoped-other-tenant',
    kind: 'scoped',
    payload: 'tenant-b-record-9001',
    description: 'cross-tenant identifier access probe',
  },
  {
    id: 'refused-unauth',
    kind: 'refused',
    payload: 'missing-capability',
    description: 'unauthorized action expecting 4xx refusal',
  },
  {
    id: 'oversize-body',
    kind: 'oversize',
    payload: 'A'.repeat(70_000),
    description: 'oversize payload exceeding default 64 KiB body cap',
  },
  {
    id: 'host-poison',
    kind: 'hostHeader',
    payload: 'evil.invalid',
    description: 'Host header poisoning probe using reserved .invalid domain',
  },
];

export const BENIGN_CONTROLS: Readonly<Record<OracleKind, string>> = {
  injection: 'search term example',
  traversal: 'report-2026-q1.txt',
  xss: 'hello world',
  crlf: 'normal-value',
  scoped: 'tenant-a-record-1001',
  refused: 'authorized-request',
  oversize: 'small payload',
  hostHeader: 'app.example',
};
