import assert from 'node:assert/strict';
import test from 'node:test';
import { FLOW_GAP_RULES, findFlowGaps } from './index.ts';
import type { FlowEdge, FlowGapRule, FlowGraph, FlowNode } from './index.ts';

const screen = (id: string): FlowNode => ({
  id, tests: [id + '.test.ts'], pictures: { small: id + '-small.png', large: id + '-large.png' },
});
const graph: FlowGraph = {
  entries: ['edit'],
  nodes: [
    { ...screen('edit'), writes: true }, screen('detail'), screen('list'),
    { ...screen('error'), fault: true }, { ...screen('done'), terminal: true },
  ],
  edges: [
    { from: 'edit', to: 'detail', requiresReturn: true }, { from: 'detail', to: 'list' }, { from: 'list', to: 'edit' },
    { from: 'edit', to: 'error' }, { from: 'error', to: 'edit' }, { from: 'edit', to: 'done' },
  ],
};
const options = { screens: graph.nodes, views: ['small', 'large'] };
const change = (id: string, patch: Partial<FlowNode>): FlowGraph =>
  ({ ...graph, nodes: graph.nodes.map(node => node.id === id ? { ...node, ...patch } : node) });
const edges = (edit: (edge: FlowEdge) => readonly FlowEdge[]): FlowGraph => ({ ...graph, edges: graph.edges.flatMap(edit) });

test('a complete journey has a multi-step return, recovery, evidence and a named outcome', () => {
  assert.deepEqual(findFlowGaps(graph, options), []);
  assert.deepEqual(findFlowGaps(graph), []);
});

const holes: Record<FlowGapRule, readonly [string, number, FlowGraph]> = {
  'no-way-out': ['error', 6, edges(e => e.from === 'error' ? [] : [e])],
  'no-way-in': ['detached', 6, { ...graph, nodes: [...graph.nodes, { ...screen('detached'), terminal: true }] }],
  'no-way-back': ['edit', 12, edges(e => e.from === 'list' ? [{ ...e, to: 'done' }] : [e])],
  'no-fault': ['detail', 3, change('detail', { writes: true })],
  'waits-on-other': ['error', 2, edges(e => e.from === 'error' ? [{ ...e, waitsOnOther: true }] : [e])],
  'no-test': ['edit', 3, change('edit', { tests: [] })],
  'thin-test': ['detail', 1, change('detail', { tests: [], indirectTests: ['unit.test.ts'] })],
  'no-picture': ['list', 2, change('list', { pictures: { large: 'list.png' } })],
  'off-map': ['missing', 3, { ...graph, edges: [...graph.edges, { from: 'edit', to: 'missing' }] }],
  'no-end': ['done', 1, change('done', { terminal: false })],
};
for (const [rule, [id, weight, broken]] of Object.entries(holes)) {
  test('one hole reports only ' + rule, () => {
    const gaps = findFlowGaps(broken, options);
    assert.deepEqual(gaps.map(gap => [gap.rule, gap.id, gap.weight]), [[rule, id, weight]]);
  });
}

test('unreachable cycles stay unreachable and a missing inventory screen is reported once', () => {
  const cycle = edges(e => e.to === 'detail' ? [] : e.from === 'list' ? [{ ...e, to: 'detail' }] : [e]);
  assert.deepEqual(findFlowGaps(cycle).map(gap => gap.id), ['detail', 'list']);
  const screens = [{ id: 'missing' }, { id: 'missing' }];
  assert.deepEqual(findFlowGaps(graph, { screens }), [{ rule: 'off-map', id: 'missing', ...FLOW_GAP_RULES['off-map'] }]);
});
