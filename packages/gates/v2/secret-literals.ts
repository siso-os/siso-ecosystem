import { entropy, findSecrets } from '../../contract/contract.api.ts';
import type { Lexed } from './expanded-rules.ts';
const SECRET_KEY =
  /(token|secret|passw(or)?d|pwd|api_?key|apikey|access_?key|private_?key|client_?secret|auth|credential|signing|webhook|session|cookie|bearer)/i;
const PLACEHOLDER_WHOLE =
  /^(x+|\*+|\.+|0+|<[^>]*>|\{\{[^}]*\}\}|\$\{[^}]*\}|your[-_ ]?[a-z_-]*)$/i;
const SLACK_WEBHOOK = /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{12,}/;
const BEARER = /\bBearer\s+([A-Za-z0-9._~+/-]{20,}=*)/;
/** The entropy floor for a value: hex tops out at 4 bits per character, so one floor for every alphabet misses hex. */
export function entropyFloor(value: string): number {
  return /^[0-9a-f]+$/i.test(value) ? 3.0 : 3.5;
}
export function looksSecret(value: string): boolean {
  if (value.length < 16 || /\s/.test(value) || PLACEHOLDER_WHOLE.test(value) || /^[a-z_./:-]+$/i.test(value)) return false;
  if (!/^[A-Za-z0-9+/=_.~-]+$/.test(value)) return false;
  return entropy(value) >= entropyFloor(value);
}
export function secretFindings(text: string, lexed: Lexed, add: (rule: string, start: number, message: string) => void): void {
  let previousEnd = -1;
  let chain = '';
  let chainStart = 0;
  for (let i = 0; i < lexed.literals.length; i += 2) {
    const start = lexed.literals[i] ?? 0;
    const end = lexed.literals[i + 1] ?? start;
    if (!['"', "'", '`'].includes(text[start - 1] ?? '')) continue;
    const value = text.slice(start, end);
    const joined = previousEnd >= 0 && /^\s*\+\s*$/.test(text.slice(previousEnd + 1, start - 1));
    if (!joined) chainStart = start;
    chain = joined ? chain + value : value;
    previousEnd = end;
    if (joined && (findSecrets(chain).length || SLACK_WEBHOOK.test(chain) || looksSecret(BEARER.exec(chain)?.[1] ?? ''))) {
      add('secret/joined', chainStart, 'Joined string literals contain a credential.');
    }
    if (SLACK_WEBHOOK.test(value)) add('secret/slack-webhook', start, 'A webhook URL is a credential.');
    if (looksSecret(BEARER.exec(value)?.[1] ?? '')) add('secret/bearer-token', start, 'An Authorization value contains a credential.');
    const key = /([\w$-]+)['"]?\s*[:=]\s*$/.exec(lexed.code.slice(Math.max(0, start - 60), start - 1))?.[1];
    if (key && SECRET_KEY.test(key) && looksSecret(value)) add('secret/generic', start, 'A credential field holds a high-entropy literal.');
  }
}
