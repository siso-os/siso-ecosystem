// What typing into a field, one key at a time, shows: the focus stays, the text stays, and the field stays where it is.
export interface FieldSpec {
  readonly type: string;
  readonly inputMode: string;
  readonly maxLength: number;
}
/** A moment while typing. `expected` is what has been typed so far. */
export interface Sample {
  readonly expected: string;
  readonly value: string;
  readonly focused: boolean;
  /** Where the next key goes, or null where the browser does not tell. */
  readonly caret: number | null;
  readonly x: number;
  readonly y: number;
}
export interface FormProblem { readonly rule: string; readonly message: string; readonly after: string }

const TEXTS: Readonly<Record<string, string>> = { number: '4821', tel: '0912345678',
  email: 'kim.lee@example.com', url: 'https://example.com/a', search: 'green tea' };
/** Something a person could type there, or null for a field that is not typed into. */
export function textFor(field: FieldSpec): string | null {
  if (!['', 'text', 'password', 'textarea', 'editable', ...Object.keys(TEXTS)].includes(field.type)) return null;
  const text = TEXTS[field.type] ?? (/^(?:numeric|decimal|tel)$/.test(field.inputMode) ? '4821' : 'Hello green tea 42');
  return field.maxLength >= 0 ? text.slice(0, field.maxLength) : text;
}

// A field may tidy what is typed, as in 4,821 or KIM. Losing, repeating or reordering a letter is what counts.
const core = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
/** Half a line: a rounding difference is not a jump, and one line of text is. */
const JUMP_PX = 8;
export function judgeTyping(samples: readonly Sample[]): FormProblem[] {
  const first = samples[0], out = new Map<string, FormProblem>();
  const add = (rule: string, after: string, message: string): void => { if (!out.has(rule)) out.set(rule, { rule: `form-walk/${rule}`, after, message }); };
  for (const now of samples) {
    const typed = now.expected;
    if (!now.focused) add('focus-lost', typed, `loses the keyboard after ${typed.length} keys`);
    if (core(now.value) !== core(typed)) add('value-jump', typed, `holds ${now.value.length} characters after ${typed.length} keys, and not the ones typed`);
    else if (now.focused && now.caret !== null && now.caret < now.value.length)
      add('caret-jump', typed, `puts the next key at ${now.caret} of ${now.value.length}`);
    if (first && (Math.abs(now.x - first.x) > JUMP_PX || Math.abs(now.y - first.y) > JUMP_PX)) {
      add('layout-shift', typed, `moves ${Math.round(now.x - first.x)},${Math.round(now.y - first.y)} px while being typed into`);
    }
  }
  return [...out.values()];
}
