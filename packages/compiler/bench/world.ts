// Draws a component, presses what can be pressed, and writes down everything that can be seen. Two programs are the same if they leave the same story.
import { compileFunction, Script } from 'node:vm';
import { call, load } from './contenders.ts';
import { say, stub } from './stubs.ts';

export interface Entry {
  readonly fn: unknown;
  /** One list of arguments for each time it is drawn. */
  readonly renders: readonly (readonly unknown[])[];
  readonly clicks: readonly string[];
}
export interface Story {
  readonly lines: readonly string[];
  readonly threw: boolean;
  /** How often an imported component was drawn: what a memo guard is there to save. */
  readonly draws: number;
}
type Exports = Readonly<Record<string, unknown>>;
type Fn = (...args: readonly unknown[]) => unknown;
const NOON = Date.UTC(2026, 0, 1, 12);
const isFn = (value: unknown): value is Fn => typeof value === 'function';
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null;

/** The code never came back. React was stopped half way, so this world is of no more use. */
export class Hung extends Error {}
const TURN = new Script('siso_turn()');

export type Import = (name: string) => unknown;

export class World {
  private readonly react = load('react');
  private readonly create = call('react', 'createElement');
  private readonly act = call('react', 'act');
  private readonly transform = call('esbuild', 'transformSync');
  private readonly root = call('react-dom/client', 'createRoot');
  private readonly document: { readonly body: { append(node: unknown): void }; createElement(tag: string): Page };
  private lines: string[] = [];
  private draws = 0;
  private readonly patience: number;
  private readonly pressed: { readonly name: string; props: Readonly<Record<string, unknown>> }[] = [];

  /** `patience`: how many milliseconds a drawing may take. */
  constructor(patience = 2000) {
    this.patience = patience;
    const { JSDOM, VirtualConsole } = load('jsdom');
    if (!isFn(JSDOM) || !isFn(VirtualConsole)) throw new Error('jsdom has no JSDOM');
    const quiet: unknown = Reflect.construct(VirtualConsole, []);
    const dom: unknown = Reflect.construct(JSDOM, ['<!doctype html><body></body>', { url: 'http://localhost/', virtualConsole: quiet }]);
    const window: unknown = isObject(dom) ? dom['window'] : null;
    if (!isObject(window)) throw new Error('jsdom has no window');
    for (const name of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'getComputedStyle', 'SVGElement', 'HTMLInputElement']) {
      Object.defineProperty(globalThis, name, { value: name === 'window' ? window : window[name], configurable: true, writable: true });
    }
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    // React's advice to people is not part of any story, and there would be thousands of lines of it.
    Object.assign(globalThis.console, { warn: () => undefined, error: () => undefined });
    const { document } = window;
    if (!isDocument(document)) throw new Error('jsdom has no document');
    this.document = document;
  }

  /** Runs a module and gives back what it exports. `code` may hold types and JSX. In `strange` code, a component nobody declared is a stand-in. */
  open(file: string, code: string, others: Import, strange = false): Exports {
    const result = this.transform(code, { loader: 'tsx', format: 'cjs', jsx: 'automatic', target: 'node22', sourcefile: file, logLevel: 'silent' });
    const js = isObject(result) ? result['code'] : '';
    const module: { exports: Exports } = { exports: {} };
    const own = new Set(['react', 'react/jsx-runtime', 'react/compiler-runtime', 'react-dom']);
    const console = { ...globalThis.console, log: this.note, info: this.note, warn: () => undefined, error: () => undefined };
    // Nothing outside the component may move: no clock, no chance, no timer that goes off in the middle of the next story.
    const never = (): number => 0;
    const still = Object.create(Math, { random: { value: () => 0.5 } });
    const Now = new Proxy(Date, {
      construct: (target, given: unknown[]) => Object(Reflect.construct(target, given.length === 0 ? [NOON] : given)),
      get: (target, key): unknown => (key === 'now' ? () => NOON : Reflect.get(target, key)),
    });
    const given = {
      require: (name: string) => (own.has(name) ? load(name) : others(name)), module, exports: module.exports, console, Math: still, Date: Now,
      setTimeout: never, setInterval: never, requestAnimationFrame: never, fetch: () => new Promise(never),
    };
    const wrap = compileFunction(`with (around) { return function (${Object.keys(given).join(', ')}) {${String(js)}\n}; }`, ['around']);
    const run: unknown = Reflect.apply(wrap, undefined, [strange ? this.anything : Object.create(null)]);
    if (isFn(run)) run(...Object.values(given));
    return module.exports;
  }

  private readonly note = (...args: readonly unknown[]): void => {
    this.lines.push(`log ${args.map((arg) => say(arg)).join(' ')}`);
  };

  /** An imported component: it shows every prop it is given, and its handlers can be pressed. */
  private readonly stubs = new Map<string, unknown>();
  part(name: string): unknown {
    const before = this.stubs.get(name);
    if (before !== undefined) return before;
    const keep = this.react['useRef'];
    const drawn = (props: Readonly<Record<string, unknown>>): unknown => {
      const mine: unknown = isFn(keep) ? keep(null) : null;
      if (isObject(mine) && mine['current'] === null) {
        const entry = { name, props };
        this.pressed.push(entry);
        Object.assign(mine, { current: entry });
      } else if (isObject(mine) && isObject(mine['current'])) Object.assign(mine['current'], { props });
      this.draws += 1;
      const { children, ...rest } = props;
      const inside = isFn(children) ? children(stub('arg'), 0) : children;
      return this.create('x-stub', { name, 'data-props': say(rest) }, inside);
    };
    // `Dialog` and `Dialog.Content` are both components, and each is the same one every time it is asked for, or React would build it anew.
    const made = new Proxy(drawn, {
      get: (target, key) => {
        const own: unknown = Reflect.get(target, key);
        return typeof key === 'string' && /^[A-Z]/.test(key) ? this.part(`${name}.${key}`) : own;
      },
    });
    this.stubs.set(name, made);
    return made;
  }
  /** Components a file draws and never says where from, as the files of brc's own bench do. */
  private readonly anything = new Proxy({}, {
    has: (_target, key) => typeof key === 'string' && /^[A-Z]/.test(key) && !(key in globalThis),
    get: (_target, key) => (typeof key === 'string' ? this.part(key) : undefined),
  });

  private async step(what: string, run: () => unknown): Promise<boolean> {
    try {
      Object.assign(globalThis, { siso_turn: () => this.act(() => { run(); }) });
      TURN.runInThisContext({ timeout: this.patience });
      await this.act(async () => { await Promise.resolve(); });
      return true;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new Hung('it never comes back');
      this.lines.push(`${what} threw ${error instanceof Error ? `${error.name}: ${plain(error.message)}` : say(error)}`);
      return false;
    }
  }

  private async press(page: Page, clicks: readonly string[]): Promise<void> {
    for (const selector of clicks) {
      const target = page.querySelector(selector);
      if (target !== null) await this.step(`click ${selector}`, () => target.click());
    }
    // Copied first: pressing may draw more.
    for (const { name, props } of this.pressed.slice()) {
      for (const [key, handler] of Object.entries(props)) {
        if (!/^on[A-Z]/.test(key) || !isFn(handler)) continue;
        await this.step(`${name}.${key}`, () => {
          this.lines.push(`${name}.${key} -> ${say(handler(stub('event'), 1))}`);
        });
      }
    }
  }

  async tell({ fn, renders, clicks }: Entry): Promise<Story> {
    this.lines = [];
    this.draws = 0;
    this.pressed.length = 0;
    const page = this.document.createElement('div');
    this.document.body.append(page);
    const root = this.root(page, { onUncaughtError: () => undefined, onCaughtError: () => undefined, onRecoverableError: () => undefined });
    if (!isRoot(root)) throw new Error('react-dom made no root');
    // A plain function is called here, inside a component, so that hooks and things that are not components can be told about as well.
    const Teller = ({ args }: { readonly args: readonly unknown[] }): unknown => {
      const out = isFn(fn) ? fn(...args) : this.create(fn, args[0]);
      return isDrawable(out) ? out : say(out);
    };
    let threw = false;
    for (const args of renders) {
      const fine = await this.step('render', () => root.render(this.create(Teller, { args })));
      threw ||= !fine;
      this.lines.push(tidy(page.innerHTML));
      if (!fine) break;
      await this.press(page, clicks);
      this.lines.push(tidy(page.innerHTML));
    }
    await this.step('unmount', () => root.unmount());
    page.remove();
    return { lines: this.lines, threw, draws: this.draws };
  }
}

interface Page { readonly innerHTML: string; querySelector(selector: string): { click(): void } | null; remove(): void }
interface Root { render(node: unknown): void; unmount(): void }
const isRoot = (value: unknown): value is Root => isObject(value) && isFn(value['render']) && isFn(value['unmount']);
const isDocument = (value: unknown): value is { readonly body: { append(node: unknown): void }; createElement(tag: string): Page } =>
  isObject(value) && 'body' in value && 'createElement' in value;
const isElement = (value: unknown): boolean => isObject(value) && '$$typeof' in value;
const isDrawable = (value: unknown): boolean =>
  value === null || isElement(value) || (Array.isArray(value) && value.length > 0 && value.every(isElement));

/** Node words these two itself, from the names of variables and from which property was read first. A compiler may change both. */
export const plain = (message: string): string => message
  .replace(/^.* is not a function$/, 'something is not a function')
  .replace(/^Cannot read properties of (undefined|null) \(reading '.*'\)$/, 'Cannot read properties of $1');

/** `useId` counts across the whole page, so its numbers depend on what was drawn before. */
function tidy(html: string): string {
  const seen = new Map<string, string>();
  return html.replace(/[_:«]r[_:]?[0-9a-z]+[_:»]/g, (id) => {
    const short = seen.get(id) ?? `id${seen.size}`;
    seen.set(id, short);
    return short;
  });
}
