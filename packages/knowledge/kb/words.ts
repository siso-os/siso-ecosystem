// Words as a question and a record share them: filler dropped, one spelling per word, one word per idea.
/** Words that carry no topic in a question about software. */
const FILLER = new Set((
  'a about actually after again all already also am an and another any anyone anything are as ask at avoid away be because been before being best '
  + 'better between big both but by can come correct could did do does doing done each else ever every find for from get give go going good got had '
  + 'handle happen has have he help her here him his how i if in into is it its just keep kind know let like long look lot made make many may me might more '
  + 'most much must my need never new no not now of off ok on once one only or other our out over own pick please put really right same say see set should '
  + 'show so some someone something still stop such take tell than that the their them then there these they thing think this those to too true try two '
  + 'under up us use used using very want was way we well were what when where whether which while who why will with without work worse would yes yet you '
  + 'your'
).split(' '));

/** Different words for one idea. Each group is stemmed, and the first word stands for the rest. */
const SAME: readonly string[] = [
  'flaky flake flakiness intermittent randomly', 'postgres postgresql pg', 'typescript ts', 'javascript js', 'pr prs', 'price money currency cent',
  'idempotent idempotency', 'monolith microservice', 'timeout deadline', 'permission authorization authorisation',
  'login logout signin signout signup auth authentication',
  'judge grader grade evaluator', 'invalid illegal bad', 'impossible unrepresentable', 'cost expensive spend bill',
  'licence license', 'colour color', 'delete remove', 'fast quick speed', 'slow latency', 'doc documentation', 'screen page',
  'agent subagent', 'secure security safe', 'kubernetes k8s', 'secret credential', 'verify proof prove',
];

/** One spelling per word: caching, cached and cache are the same word. */
export function stem(word: string): string {
  let w = word;
  if (w.length > 4 && w.endsWith('ies')) w = `${w.slice(0, -3)}y`;
  else if (w.length > 3 && w.endsWith('s') && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  if (w.length > 5 && w.endsWith('ly')) w = w.slice(0, -2);
  const cut = /^(?:(.{3,})(?:ing|ed)|(.{4,})ion)$/.exec(w)?.slice(1).find(Boolean);
  if (cut !== undefined && /[aeiouy]/.test(cut)) w = cut.replace(/([^aeiouls])\1$/, '$1');
  return w.length > 3 && w.endsWith('e') ? w.slice(0, -1) : w;
}

const ALIAS = new Map(SAME.flatMap((group) => {
  const words = group.split(' ').map(stem);
  return words.map((w) => [w, words[0] ?? w] as const);
}));
const canonical = new Map<string, string>();
/** The one spelling a word is compared by. */
export const canon = (word: string): string => {
  const known = canonical.get(word), found = known ?? ALIAS.get(stem(word)) ?? stem(word);
  canonical.set(word, found);
  return found;
};
/** Two words that are one: "logged out" is about logging in, and not about logs. */
const PAIRED = 'login logout signin signout signup setup backup rollback rollout timeout shutdown startup cleanup lookup fallback handover';
const split = (one: string): string => one.replace(/^(.+)(in|out|up|down|back|over)$/, (_, first: string, second: string) => `${stem(first)} ${second}`);
const PAIRS = new Map(PAIRED.split(' ').map((one) => [split(one), one]));
const SECOND = new Set([...PAIRS.keys()].map((pair) => pair.split(' ')[1]));
/** "The logs in production" are logs, so a first word that ends in s stays as it is. */
const paired = (first = '', second = ''): string | undefined =>
  SECOND.has(second) && !first.endsWith('s') ? PAIRS.get(`${stem(first)} ${second}`) : undefined;
/** The words of a text that carry a topic, as written. */
export const spoken = (text: string): string[] => {
  const said = text.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
  return said.flatMap((w, i) => {
    const one = paired(w, said[i + 1]);
    if (one !== undefined) return [one];
    return FILLER.has(w) || FILLER.has(w.replace(/s$/, '')) || paired(said[i - 1], w) !== undefined ? [] : [w];
  });
};
export const words = (text: string): string[] => spoken(text).map(canon);
