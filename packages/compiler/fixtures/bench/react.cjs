// A React small enough to read, for tests that draw without installing the real one: components, hooks, context, and a tree that can be pressed.
// It keeps the one promise the bench measures: an element that is the very same as last time is not drawn again.
'use strict';

const ELEMENT = Symbol.for('react.transitional.element');
const FRAGMENT = Symbol.for('react.fragment');
const MEMO = Symbol.for('react.memo');
const FORWARD = Symbol.for('react.forward_ref');
const EMPTY = Symbol.for('react.memo_cache_sentinel');

const element = (type, props, key = null) => ({ $$typeof: ELEMENT, type, key, props });
function createElement(type, config, ...children) {
  const { key = null, ...props } = config ?? {};
  if (children.length > 0) props.children = children.length === 1 ? children[0] : children;
  return element(type, props, key);
}

/** The component being drawn, and the drawing it is part of. */
let mine = null;
let root = null;
const roots = new Set();

function slot(make) {
  if (mine === null) throw new Error('a hook was called outside a component');
  const at = mine.next++;
  if (at === mine.slots.length) mine.slots.push(make());
  return mine.slots[at];
}
const same = (a, b) => a !== undefined && b !== undefined && a.length === b.length && a.every((one, i) => Object.is(one, b[i]));

function useReducer(reduce, first, init) {
  const owner = root;
  const kept = slot(() => {
    const made = { value: init === undefined ? first : init(first), send: null };
    made.send = (action) => {
      const value = made.reduce(made.value, action);
      if (Object.is(value, made.value)) return;
      made.value = value;
      // Who asked is not looked up: everything is drawn again.
      Object.assign(owner, { stale: true, fresh: true });
    };
    return made;
  });
  kept.reduce = reduce;
  return [kept.value, kept.send];
}
const useState = (first) => useReducer(
  (old, next) => (typeof next === 'function' ? next(old) : next), first, (given) => (typeof given === 'function' ? given() : given),
);
const useRef = (current) => slot(() => ({ current }));
function useMemo(make, deps) {
  const kept = slot(() => ({}));
  if (!same(kept.deps, deps)) Object.assign(kept, { value: make(), deps });
  return kept.value;
}
const useCallback = (fn, deps) => useMemo(() => fn, deps);
function useEffect(run, deps) {
  const kept = slot(() => ({}));
  if (!same(kept.deps, deps)) root.effects.push({ kept, run });
  kept.deps = deps;
}
function createContext(value) {
  const context = { value };
  context.Provider = { context };
  return context;
}
const useContext = (context) => context.value;
const memo = (type) => ({ $$typeof: MEMO, type });
const forwardRef = (render) => ({ $$typeof: FORWARD, render });
/** What compiled code keeps its values in. */
const cache = (size) => slot(() => Array.from({ length: size }, () => EMPTY));

const isElement = (value) => typeof value === 'object' && value !== null && value.$$typeof === ELEMENT;

/** Everything `value` draws, as a flat list of texts and tags. `old` is what the same place drew last time. */
function draw(value, old, parent) {
  if (value === null || value === undefined || typeof value === 'boolean') return { value, out: [] };
  if (typeof value === 'object' && !isElement(value) && typeof value[Symbol.iterator] === 'function') {
    const kids = [...value].map((item, i) => {
      const key = isElement(item) && item.key !== null ? `key ${item.key}` : i;
      return { key, ...draw(item, old?.kids?.find((kid) => kid.key === key), parent) };
    });
    return { value, kids, out: kids.flatMap((kid) => kid.out) };
  }
  if (!isElement(value)) {
    if (typeof value === 'object' || typeof value === 'function') throw new Error(`${typeof value} is not something to draw`);
    return { value, out: [String(value)] };
  }
  if (old?.value === value && !root.fresh) return old;
  return drawElement(value, old?.value?.type === value.type ? old : undefined, parent);
}

function drawElement(value, old, parent) {
  const { type, props } = value;
  if (type === FRAGMENT) {
    const inner = draw(props.children, old?.inner, parent);
    return { value, inner, out: inner.out };
  }
  if (typeof type === 'string') {
    const tag = { tag: type, props, parent, inner: null };
    tag.inner = draw(props.children, old?.inner, tag);
    if (props.ref !== undefined && props.ref !== null) props.ref.current = tag;
    return { value, inner: tag.inner, out: [tag] };
  }
  if (type.context !== undefined) {
    const before = type.context.value;
    const fresh = root.fresh;
    root.fresh ||= old !== undefined && !Object.is(old.value.props.value, props.value);
    type.context.value = props.value;
    const inner = draw(props.children, old?.inner, parent);
    type.context.value = before;
    root.fresh = fresh;
    return { value, inner, out: inner.out };
  }
  const outer = mine;
  mine = { slots: old?.slots ?? [], next: 0 };
  let made = null;
  // A component that sets its own state while it is drawn is drawn once more, at once.
  let again = true;
  for (let tries = 0; again && tries <= 25; tries += 1) {
    const { stale: before, fresh } = root;
    root.stale = false;
    mine.next = 0;
    made = call(type, props);
    again = root.stale;
    Object.assign(root, { stale: before, fresh });
  }
  if (again) throw new Error('Too many re-renders.');
  const { slots } = mine;
  mine = outer;
  const inner = draw(made, old?.inner, parent);
  return { value, slots, inner, out: inner.out };
}
function call(type, props) {
  if (type.$$typeof === MEMO) return call(type.type, props);
  if (type.$$typeof !== FORWARD) return type(props);
  const { ref = null, ...rest } = props;
  return type.render(rest, ref);
}

function flush() {
  for (const one of roots) {
    root = one;
    for (let turns = 0; one.stale; turns += 1) {
      if (turns > 50) throw new Error('Maximum update depth exceeded.');
      one.stale = false;
      try {
        one.drawn = draw(one.given, one.drawn, null);
      } catch (error) {
        Object.assign(one, { drawn: undefined, given: null, effects: [] });
        mine = null;
        throw error;
      }
      one.fresh = false;
      for (const { kept, run } of one.effects.splice(0)) {
        kept.undo?.();
        kept.undo = run();
        one.ran.add(kept);
      }
    }
  }
}
function act(run) {
  const said = run();
  if (typeof said?.then === 'function') return said.then(flush);
  flush();
  return undefined;
}

const escaped = (raw) => String(raw).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const NAMES = { className: 'class', htmlFor: 'for' };
function html(piece) {
  if (typeof piece === 'string') return escaped(piece);
  const { tag, props, inner } = piece;
  const words = Object.entries(props).filter(([name, value]) => name !== 'children' && name !== 'ref' && ['string', 'number', 'boolean'].includes(typeof value))
    .map(([name, value]) => ` ${NAMES[name] ?? name}="${escaped(value)}"`);
  return `<${tag}${words.join('')}>${inner.out.map(html).join('')}</${tag}>`;
}
/** `#id` or a tag. */
function find(pieces, selector) {
  for (const piece of pieces) {
    if (typeof piece === 'string') continue;
    if (selector === piece.tag || selector === `#${piece.props.id}`) return piece;
    const inside = find(piece.inner.out, selector);
    if (inside !== null) return inside;
  }
  return null;
}
const click = (piece) => {
  for (let at = piece; at !== null; at = at.parent) at.props.onClick?.({ type: 'click' });
};

/** Gives the page (jsdom.cjs) its two ways of being looked at. */
function createRoot(page) {
  const one = { given: null, drawn: undefined, stale: false, fresh: false, effects: [], ran: new Set() };
  const pieces = () => one.drawn?.out ?? [];
  Object.defineProperty(page, 'innerHTML', { get: () => pieces().map(html).join('') });
  page.querySelector = (selector) => {
    const piece = find(pieces(), selector);
    return piece === null ? null : { click: () => click(piece) };
  };
  roots.add(one);
  return {
    render: (given) => { Object.assign(one, { given, stale: true }); },
    unmount: () => {
      roots.delete(one);
      for (const kept of one.ran) kept.undo?.();
    },
  };
}

module.exports = {
  createElement, createContext, memo, forwardRef, act, Fragment: FRAGMENT,
  useState, useReducer, useRef, useMemo, useCallback, useEffect, useLayoutEffect: useEffect, useContext,
  compilerRuntime: { c: cache },
  jsxRuntime: { jsx: element, jsxs: element, Fragment: FRAGMENT },
  client: { createRoot },
};
