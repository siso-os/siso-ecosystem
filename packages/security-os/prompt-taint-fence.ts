// SPDX-License-Identifier: MIT
// The Rule of Two for a program with a model in it. One turn may hold at most two of these three: text from strangers, private data,
// and a way to act or send. With all three, whoever wrote the text can have the data sent to them, however good the prompt is.
//   checkPromptTaint(repo)   finds the turns that hold all three, by following the names in the code
//   createTurn(...)          the same rule while the program runs: what was read decides what may still be done
// Rule of Two: https://ai.meta.com/blog/practical-ai-agent-security/. Three legs: https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/
import { sha256 } from '../contract/contract.api.ts';
import type { CheckResult, Finding, Range, Repo, Source } from './source.ts';
import { closing, expressionEnd, follow, functionAround, parts, property } from './source.ts';

const MODEL = new RegExp(
  String.raw`(?<![\w$])(?:[\w$]+(?:\([^()]*\))?\s*\.\s*)*(?:generateText|streamText|generateObject|streamObject` +
    String.raw`|messages\s*\.\s*(?:create|stream|parse)|completions\s*\.\s*create` +
    String.raw`|responses\s*\.\s*create|generateContent|invokeModel|converse|(?:call|ask|run|invoke|query` +
    String.raw`|prompt)_?(?:Model|LLM|Llm|Claude|Gpt|GPT|Agent|Ai|AI|Anthropic|OpenAI|Gemini)\w*|llm(?:\s*\.\s*\w+)?` +
    String.raw`|(?:model|agent|chain)\s*\.\s*(?:invoke|generate|call|run|complete))\s*(?:<[^()]*>)?\s*\(`,
  'g',
);
/** Cheap, and true wherever MODEL can be: most files never see the long one. */
const MAY_CALL = new RegExp(
  String.raw`generate|stream(?:Text|Object)|messages|completions|responses|invoke|converse|llm|(?:call|ask|run|query` +
    String.raw`|prompt)_?(?:Model|LLM|Llm|Claude|Gpt|GPT|Agent|Ai|AI|Anthropic|OpenAI|Gemini)|(?:model|agent|chain)\s*\.`,
);
const STRANGER = new RegExp(
  String.raw`(?<![\w$])(?:(?:c|ctx|context)\s*\.\s*)?(?:req|request)\s*\.\s*(?:body|json\s*\(|text\s*\(|query|formData\s*\(|rawBody|param\w*)` +
    String.raw`|(?<![\w$])(?:e?mail|message|msg|webhook|ticket|comment|review|page|attachment|document|doc|upload` +
    String.raw`|transcript|feedback|issue|inbound|incoming)\s*\??\.\s*(?:body|text|html|textContent|innerText|subject` +
    String.raw`|payload|description)\b` +
    String.raw`|\.\s*(?:innerText|innerHTML|textContent)\b|(?<![\w$.])(?:user|customer|visitor|stranger|email|inbound` +
    String.raw`|incoming|web|page|document|untrusted|scraped|external)_?(?:Input|Message|Text|Body|Content|Prompt|Html` +
    String.raw`|Markdown)s?(?![\w$])` +
    String.raw`|(?<![\w$.])untrusted\w*|\b(?:scrape|crawl|readPdf|extractText|fetchPage|readInbox|fetchEmails?)\w*\s*\(`,
);
const PRIVATE = new RegExp(
  String.raw`(?<![\w$])(?:db|prisma|database|pool|knex|drizzle|supabase|sql)\s*(?:\.\s*\w+|${'`'})|\.\s*(?:findMany|findUnique|findFirst|findOne)\s*\(` +
    String.raw`|(?<![\w$.])(?:\w*(?:[cC]ustomers?|[pP]ayroll|[sS]alar(?:y|ies)|[iI]nvoices?|[sS]ecrets?|[cC]redentials?` +
    String.raw`|[pP]rivateData|[mM]edicalRecords?|[pP]atients?|[bB]ankAccounts?|[pP]asswords?|crm))(?![\w$])` +
    String.raw`|process\.env\.\w*(?:SECRET|KEY|TOKEN|PASSWORD)\b`,
);
const SENDS = new RegExp(
  String.raw`(?<![\w$])((?:[\w$]+\s*\.\s*)*(?:fetch|axios(?:\s*\.\s*\w+)?|send\w*|reply\w*|postMessage|publish\w*` +
    String.raw`|notify\w*|forward\w*|(?:execute|run|call|dispatch|invoke)_?Tools?\w*|tool\s*\.\s*execute))\s*\(` +
    String.raw`|(?<![\w$])tools?\s*\[[^\]]*\]\s*(?:\.\s*\w+\s*)?\(`,
  'g',
);
const RUNS = new RegExp(
  String.raw`(?<![\w$])(?:(?:child_process|cp|vm)\s*\.\s*)?(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|eval` +
    String.raw`|runInNewContext|runInThisContext|new\s+Function)\s*\(`,
  'g',
);
/** What a tool is called, or does, when it can change or send something. */
const ACTS = /send|e?mail|post|fetch|http|exec|shell|bash|write|delete|update|insert|refund|pay|transfer|publish|browser|navigate/i;
const FENCED = /(?<![\w$.])(?:(?:llmFence|fence)\s*\.\s*)?(?:fence|buildTurn|inert)\s*\(/g,
  RELEASED = /(?<![\w$])release\s*\(/g;
const PERSON = new RegExp(
  String.raw`\b(?:require|await|request|ask(?:For)?|wait(?:For)?|get|assert|ensure)\w*(?:Approval|Approved` +
    String.raw`|Confirmation|Consent)\w*\s*\(|\bhuman(?:Approv|Confirm)\w*\s*\(|\bproposeAction\s*\(` +
    String.raw`|\bbuildActionCard\s*\(|\bneedsApproval\s*:\s*(?!false)`,
);
const MAY = /\b(?:require|assert|enforce|check)\w*Capabilit\w*\s*\(|\bturn\s*\.\s*act\s*\(/,
  GATE = /\bcheckAnswer\s*\(|\brelease\s*\(/;

/** What a value may carry. `fenced`: strangers' words, marked as such. `model…`: written by a model that had read that. */
type Label = 'stranger' | 'fenced' | 'private' | 'model-stranger' | 'model-fenced' | 'model-private';
type Labels = Set<Label>;
interface Flow {
  readonly src: Source;
  readonly names: Map<string, Labels>;
  readonly calls: readonly ModelCall[];
}
interface ModelCall {
  readonly at: number;
  readonly open: number;
  readonly close: number;
}

/** Where the arguments of each call of `rx` lie. */
const inside = (code: string, rx: RegExp, from: number): readonly Range[] =>
  [...code.matchAll(rx)].map((m) => {
    const open = m.index + m[0].length - 1;
    return { from: from + open, to: from + closing(code, open) };
  });

function labelsOf(flow: Flow, range: Range): Labels {
  const { src, names, calls } = flow,
    code = src.code.slice(range.from, range.to),
    out: Labels = new Set();
  const fenced = inside(code, FENCED, range.from),
    released = inside(code, RELEASED, range.from),
    held = calls.filter((c) => c.at >= range.from && c.close <= range.to);
  const within = (at: number, all: readonly Range[]): boolean => all.some((r) => at > r.from && at < r.to);
  const put = (at: number, label: Label): void => {
    if (held.some((c) => at > c.open && at < c.close)) return; // it went to the model: what comes out is the model's
    if (label.startsWith('model-') && within(at, released)) return;
    out.add(label === 'stranger' && within(at, fenced) ? 'fenced' : label);
  };
  for (const m of code.matchAll(new RegExp(STRANGER.source, 'g'))) put(range.from + m.index, 'stranger');
  for (const m of code.matchAll(new RegExp(PRIVATE.source, 'g'))) put(range.from + m.index, 'private');
  for (const m of code.matchAll(/(?<![\w$.]|\.\s)[A-Za-z_$][\w$]*(?!\s*:(?!:))|(?<=\.\.\.)[A-Za-z_$][\w$]*|(?<=\?[^:;]*)[A-Za-z_$][\w$]*(?=\s*:)/g)) {
    for (const label of names.get(m[0]) ?? []) put(range.from + m.index, label);
  }
  for (const call of held) {
    if (within(call.at, released)) continue;
    for (const label of toModel(flow, call))
      if (!label.startsWith('model-')) out.add(`model-${label}` as Label);
      else out.add(label);
  }
  return out;
}

/** What the model gets to read. Its key and its address are not part of that. */
function toModel(flow: Flow, call: ModelCall): Labels {
  const { src } = flow,
    out: Labels = new Set();
  for (const one of parts(src.code, call.open).list) {
    const all =
      src.code[one.from] === '{'
        ? parts(src.code, one.from).list.filter(
            (p) =>
              !/^['"]?(?:apiKey|api_key|headers|model|client|baseURL|tools|signal|auth\w*|token)['"]?\s*[:,]?/.test(src.said.slice(p.from, p.to)),
          )
        : [one];
    for (const part of all) for (const label of labelsOf({ ...flow, calls: flow.calls.filter((c) => c !== call) }, part)) out.add(label);
  }
  return out;
}

const boundTo = (written: string): readonly string[] =>
  /^[{[]/.test(written)
    ? written
        .slice(1, -1)
        .split(',')
        .map((one) => /([\w$]+)\s*(?:=.*)?$/.exec(one.trim())?.[1] ?? '')
        .filter((n) => n !== '')
    : [written];

/** Every name in the function, with what it may carry, until nothing new comes to light. */
function followNames(src: Source, scope: Range, calls: readonly ModelCall[]): Flow {
  const code = src.code.slice(scope.from, scope.to),
    flow: Flow = { src, names: new Map(), calls };
  const gives: { readonly to: readonly string[]; readonly range: Range }[] = [];
  for (const m of code.matchAll(/(?<![\w$.])(?:(?:const|let|var)\s+)?([\w$]+|\{[^{}=]*\}|\[[^[\]=]*\])\s*(?::[^=;(){}]+)?\s*\+?=(?![=>])\s*/g)) {
    const from = scope.from + m.index + m[0].length;
    gives.push({ to: boundTo(m[1] ?? ''), range: { from, to: Math.min(expressionEnd(src.code, from), scope.to) } });
  }
  for (const m of code.matchAll(/\bfor\s*(?:await\s*)?\(\s*(?:const|let|var)\s+([\w$]+|\{[^{}]*\}|\[[^[\]]*\])\s+of\s+/g)) {
    const from = scope.from + m.index + m[0].length;
    gives.push({ to: boundTo(m[1] ?? ''), range: { from, to: closing(src.code, src.code.indexOf('(', scope.from + m.index)) } });
  }
  for (const m of code.matchAll(/(?<![\w$.])([\w$]+)\s*\.\s*(?:push|unshift|append|set|add)\s*\(/g)) {
    const open = scope.from + m.index + m[0].length - 1;
    gives.push({ to: [m[1] ?? ''], range: { from: open + 1, to: closing(src.code, open) } });
  }
  for (let before = -1, now = 0, rounds = 0; before !== now && rounds < 12; rounds++) {
    before = now;
    now = 0;
    for (const { to, range } of gives) {
      const labels = labelsOf(flow, range);
      if (labels.size) for (const name of to) flow.names.set(name, new Set([...(flow.names.get(name) ?? []), ...labels]));
    }
    for (const labels of flow.names.values()) now += labels.size;
  }
  return flow;
}

const FIX =
  "Break one of the three. Let the model that reads strangers' text see no private data, " +
  'or wait for a person before anything leaves (`packages/app/approvals`), ' +
  'or fence the text and gate the answer (`buildTurn`, `release` in `packages/llm-fence`). `createTurn` holds the rule while it runs.';

export function checkPromptTaint(all: Repo): CheckResult {
  const findings: Finding[] = [];
  let seen = 0;
  for (const src of all.sources(MAY_CALL)) {
    const calls = [...src.code.matchAll(MODEL)]
      .filter((m) => !/\bfunction\s*\*?\s*$/.test(src.code.slice(Math.max(0, m.index - 12), m.index)))
      .map((m) => {
        const open = m.index + m[0].length - 1;
        return { at: m.index, open, close: closing(src.code, open) };
      })
      .filter((c) => !/^\s*(?::[^;{}]+)?\{/.test(src.code.slice(c.close + 1, c.close + 200))); // `async generate(…) {` makes one
    const told = new Set<number>();
    const add = (rule: string, at: number, message: string, fix: string): void => {
      if (told.has(at)) return;
      told.add(at);
      findings.push({ rule, file: src.path, line: src.lineOf(at), message, fix });
    };
    for (const scope of new Map(
      calls.map((c) => {
        const s = functionAround(src.code, c.at);
        return [s.from, s] as const;
      }),
    ).values()) {
      const here = calls.filter((c) => c.at >= scope.from && c.close <= scope.to),
        flow = followNames(src, scope, here);
      seen += here.length;
      for (const call of here) toolsHeld(all, flow, call, add);
      sinks(flow, scope, here, add);
    }
  }
  return { check: 'prompt-taint-fence', seen, findings };
}

type Add = (rule: string, at: number, message: string, fix: string) => void;

/** `tools: { sendEmail }` in a call that has read strangers' words and private data: the model decides by itself what to send. */
function toolsHeld(all: Repo, flow: Flow, call: ModelCall, add: Add): void {
  const { src } = flow,
    object = parts(src.code, call.open).list.find((one) => src.code[one.from] === '{'),
    tools = object ? property(src, object.from, /^tools$/) : null;
  if (!tools) return;
  const named = src.code.slice(tools.from, tools.to),
    found = /^[\w$.]+$/.test(named) ? follow(all, src, named) : { src, range: tools };
  const said = found ? found.src.said.slice(found.range.from, found.range.to) : '',
    reads = toModel(flow, call);
  if (
    !(reads.has('stranger') || reads.has('fenced')) ||
    !(reads.has('private') || PRIVATE.test(said)) ||
    (found && !ACTS.test(said)) ||
    PERSON.test(said) ||
    MAY.test(said)
  )
    return;
  add('rule-of-two', call.at, 'this model reads text from strangers and private data, and holds tools that act or send without asking anybody', FIX);
}

function sinks(flow: Flow, scope: Range, calls: readonly ModelCall[], add: Add): void {
  const { src } = flow,
    code = src.code.slice(scope.from, scope.to),
    last = (at: number): number => Math.max(...calls.filter((c) => c.at < at).map((c) => c.close), scope.from);
  for (const m of code.matchAll(RUNS)) {
    const at = scope.from + m.index,
      open = at + m[0].length - 1,
      labels = labelsOf(flow, { from: open + 1, to: closing(src.code, open) });
    const between = src.code.slice(last(at), at);
    if (!(labels.has('model-stranger') || labels.has('model-fenced')) || PERSON.test(between) || MAY.test(between)) continue;
    add(
      'untrusted-text-runs-code',
      at,
      "a model that has read strangers' text writes what is run here, so they can run their own. A fence around the text does not stop that",
      'Let the model choose from a fixed list of actions, or show a person exactly what will run and wait for a yes.',
    );
  }
  for (const m of code.matchAll(SENDS)) {
    const at = scope.from + m.index,
      open = at + m[0].length - 1;
    if (calls.some((c) => c.at <= at && at < c.close)) continue; // the model call itself, or something that feeds it
    const labels = labelsOf(flow, { from: open + 1, to: closing(src.code, open) }),
      between = src.code.slice(last(at), at);
    if (
      !(labels.has('model-stranger') || labels.has('model-fenced')) ||
      !labels.has('model-private') ||
      PERSON.test(between) ||
      MAY.test(between) ||
      GATE.test(between)
    )
      continue;
    add(
      'rule-of-two',
      at,
      "what a model wrote after it had read both strangers' text and private data is sent from here, and nothing looks at it first",
      FIX,
    );
  }
}

export type Leg = 'stranger' | 'private';
export interface Action {
  readonly name: string;
  readonly payload: unknown;
}
export type TurnVerdict =
  { readonly ok: true } | { readonly ok: false; readonly why: 'not-allowed' | 'needs-a-person' | 'unreadable'; readonly held: readonly string[] };
export interface Turn {
  /** Say what was read before the model sees it. There is no way to take it back: a model does not forget within a turn. */
  readonly read: (leg: Leg, what: string) => void;
  /** Ask before every action. Only `{ ok: true }` may go on. */
  readonly act: (action: Action) => TurnVerdict;
  /** A person said yes to this one action. It counts once, and for nothing else. Call it from their button, never from a tool. */
  readonly approve: (action: Action, by: string) => void;
}

/** The same value gives the same text whatever the order of its keys. What JSON would drop or change throws: `canonicalJson`
 *  in packages/contract writes two dates alike, and a yes to one would then be a yes to the other. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const plain: unknown = Object.getPrototypeOf(v);
    if (plain !== Object.prototype && plain !== null) throw new TypeError('only plain data can be approved');
    return `{${Object.entries(v)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, one]) => `${JSON.stringify(k)}:${canonical(one)}`)
      .join(',')}}`;
  }
  if (v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return JSON.stringify(v);
  throw new TypeError('only plain data can be approved');
}

const digest = ({ name, payload }: Action): string => sha256(canonical([name, payload]));

/**
 * The Rule of Two for one turn of an agent. `mayDo` lists the actions it has at all; everything else is refused.
 * Once it has read both strangers' text and private data, each action waits for a person who saw exactly that action.
 */
export function createTurn(mayDo: readonly string[]): Turn {
  const allowed = new Set(mayDo),
    held = new Map<Leg, string>(),
    yes = new Set<string>();
  return {
    read: (leg, what) => {
      if (leg !== 'stranger' && leg !== 'private') throw new TypeError(`unknown kind of input: ${String(leg)}`);
      held.set(leg, held.get(leg) ?? what);
    },
    approve: (action, by) => {
      if (by.trim() === '') throw new TypeError('an approval needs the name of a person');
      yes.add(digest(action));
    },
    act: (action) => {
      const reasons = [...held].map(([leg, what]) => `${leg}: ${what}`);
      if (!allowed.has(action.name)) return { ok: false, why: 'not-allowed', held: reasons };
      if (held.size < 2) return { ok: true };
      try {
        return yes.delete(digest(action)) ? { ok: true } : { ok: false, why: 'needs-a-person', held: reasons };
      } catch {
        return { ok: false, why: 'unreadable', held: reasons };
      }
    },
  };
}
