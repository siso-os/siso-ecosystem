// Wide events: one structured line per event, secrets redacted at the boundary.
const SECRET_KEYS = /token|password|secret|authorization/i;

export function redact(fields: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, SECRET_KEYS.test(k) ? '[redacted]' : v]));
}

export function emitEvent(name: string, fields: Readonly<Record<string, string>>): void {
  console.info(JSON.stringify({ event: name, ...redact(fields) }));
}
