// Puts the real words back where brc was given stand-ins (brief.core.ts), by walking its output beside the source.
import { bare, kid, kids, nameOf, present, type Ast } from './ast.core.ts';
import { standKind, type Edit, type Stands } from './brief.core.ts';
import { endOf, startOf } from './components.core.ts';
import { refuse } from './guards.core.ts';
import { Comparison } from './same.core.ts';
import type { Compiled } from './units.core.ts';

/** The text of a template between two values. Parsers disagree on where such a piece starts, but not on its words. */
function rawPart(node: Ast): string {
  const { value } = node;
  return typeof value === 'object' && value !== null && 'raw' in value && typeof value.raw === 'string' ? value.raw : refuse('a template without its text');
}

export class Fitting extends Comparison {
  readonly edits: Edit[] = [];
  private readonly source: string;
  private readonly stands: Stands;

  constructor(compiled: Compiled, source: string, stands: Stands) {
    super(compiled);
    this.source = source;
    this.stands = stands;
  }

  protected override standIn(s: Ast, o: Ast): boolean {
    const stand = this.stands.get(nameOf(o.type === 'CallExpression' ? kid(o, 'callee') : o));
    if (stand !== undefined) this.stoodFor(s, o, stand);
    else if (s.type === 'ThrowStatement' && o.type === 'ReturnStatement') this.thrown(s, o);
    else return false;
    return true;
  }

  protected override listed(name: string): void {
    const unit = this.temps.get(name);
    const id = unit?.node.type === 'VariableDeclaration' ? kid(present(kids(unit.node, 'declarations'))[0] ?? unit.node, 'id') : null;
    if (id === null) super.listed(name);
    else this.put(startOf(id), endOf(id), `[...${name}]`);
  }

  private put(start: number, end: number, words: string): void {
    this.edits.push([start, end, words]);
  }

  /** `o` is a stand-in, alone or called. It must stand for this very piece of the source, and what it was given must match too. */
  private stoodFor(s: Ast, o: Ast, stand: Ast): void {
    if (stand !== s && stand !== s['origin']) refuse('a stand-in came back in another place');
    const args = o.type === 'CallExpression' ? present(kids(o, 'arguments')) : [];
    const callee = kid(o, 'callee') ?? o;
    const kind = standKind(nameOf(callee));
    const [first] = args;
    if (kind === 're') this.put(startOf(o), endOf(o), this.source.slice(startOf(s), endOf(s)));
    else if (kind === 'new') {
      const name = kid(s, 'callee');
      if (name !== null) this.put(startOf(callee), endOf(callee), `new ${this.source.slice(startOf(name), endOf(name))}`);
      this.list(kids(s, 'arguments'), args, 'arguments');
      this.happens(true);
    } else if (kind === 'throw' && first !== undefined) {
      this.put(startOf(o), startOf(first), '(');
      this.put(endOf(first), endOf(o), ')');
      this.value(kid(s, 'argument'), first, 'argument');
      this.happens(true);
    } else if (kind === 'async' && first !== undefined) {
      const made = bare(this.temps.get(nameOf(first))?.init ?? first);
      this.put(startOf(callee), endOf(callee), '');
      this.put(startOf(made), startOf(made), 'async ');
      this.same({ ...s, async: false, origin: null }, first);
    } else if (kind === 'await' && first !== undefined) {
      this.put(startOf(callee), endOf(callee), 'await ');
      this.value(kid(s, 'argument'), first, 'argument');
      this.happens(true);
    } else if (kind === 'tpl' || kind === 'tag') this.words(s, o, args, kind === 'tag');
    else refuse('a stand-in came back changed');
  }

  /** `_tpl0_(a, b)` as `${a} and ${b}` again. */
  private words(s: Ast, o: Ast, args: readonly Ast[], tagged: boolean): void {
    const quasi = tagged ? kid(s, 'quasi') : s;
    const tag = tagged ? kid(s, 'tag') : null;
    if (quasi === null) return;
    const texts = present(kids(quasi, 'quasis')).map(rawPart);
    this.list(kids(quasi, 'expressions'), args, 'expressions');
    let from = startOf(o);
    const lead = tag === null ? '`' : `${this.source.slice(startOf(tag), endOf(tag))}\``;
    for (const [i, arg] of args.entries()) {
      this.put(from, startOf(arg), `${i === 0 ? lead : '}'}${texts[i] ?? ''}\${`);
      from = endOf(arg);
    }
    this.put(from, endOf(o), `${args.length === 0 ? lead : '}'}${texts.at(-1) ?? ''}\``);
    if (tagged) this.happens(true);
  }

  private thrown(s: Ast, o: Ast): void {
    const value = kid(o, 'argument');
    if (value === null || standKind(nameOf(kid(bare(value), 'callee'))) !== 'throw') return refuse('a throw became a return');
    this.put(startOf(o), startOf(o) + 'return'.length, 'throw');
    return this.same(s, value);
  }
}
