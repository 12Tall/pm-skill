import test from 'node:test';
import assert from 'node:assert/strict';
import {analyzeDependencyGraph} from '../../src/dependency-graph.js';

const INVALID_MESSAGE = 'Invalid dependency graph argument';
const CYCLE_MESSAGE = 'Dependency graph contains a cycle';

function edge(prerequisiteId, dependentId) {
  return {prerequisiteId, dependentId};
}

function graph(nodeIds = [], edges = []) {
  return {
    contract: 'pm.dependency-graph',
    version: 1,
    nodeIds,
    edges,
  };
}

function captureFailure(callback) {
  let caught;
  try {
    callback();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error, 'expected an Error');
  return caught;
}

function expectInvalid(value) {
  const error = captureFailure(() => analyzeDependencyGraph(value));
  assert.equal(error.code, 'INVALID_ARGUMENT');
  assert.equal(error.message, INVALID_MESSAGE);
  return error;
}

function expectCycle(value) {
  const error = captureFailure(() => analyzeDependencyGraph(value));
  assert.equal(error.code, 'DEPENDENCY_CYCLE');
  assert.equal(error.message, CYCLE_MESSAGE);
  return error;
}

function permutations(values) {
  if (values.length < 2) return [[...values]];
  return values.flatMap((value, index) => permutations([
    ...values.slice(0, index),
    ...values.slice(index + 1),
  ]).map((rest) => [value, ...rest]));
}

function countedDag(edgeCount) {
  const nodeIds = Array.from({length: 101}, (_, index) => `N${String(index).padStart(3, '0')}`);
  const edges = [];
  outer: for (let prerequisite = 0; prerequisite < nodeIds.length; prerequisite += 1) {
    for (let dependent = prerequisite + 1; dependent < nodeIds.length; dependent += 1) {
      edges.push(edge(nodeIds[prerequisite], nodeIds[dependent]));
      if (edges.length === edgeCount) break outer;
    }
  }
  assert.equal(edges.length, edgeCount);
  return graph([...nodeIds].reverse(), [...edges].reverse());
}

test('empty graph returns the exact synchronous detached analysis shape', () => {
  const input = graph();
  const result = analyzeDependencyGraph(input);

  assert.equal(result instanceof Promise, false);
  assert.deepEqual(result, {
    contract: 'pm.dependency-analysis',
    version: 1,
    graph: {
      contract: 'pm.dependency-graph',
      version: 1,
      nodeIds: [],
      edges: [],
    },
    topologicalOrder: [],
  });
  assert.deepEqual(Reflect.ownKeys(result).sort(), ['contract', 'graph', 'topologicalOrder', 'version']);
  assert.deepEqual(Reflect.ownKeys(result.graph).sort(), ['contract', 'edges', 'nodeIds', 'version']);
  assert.notEqual(result.graph, input);
  assert.notEqual(result.graph.nodeIds, input.nodeIds);
  assert.notEqual(result.graph.edges, input.edges);
  assert.notEqual(result.graph.nodeIds, result.topologicalOrder);
});

test('edge direction, diamonds, disconnected nodes, and newly available tie-breaking are respected', () => {
  const directed = analyzeDependencyGraph(graph(['A', 'B', 'C'], [edge('B', 'A')]));
  assert.deepEqual(directed.topologicalOrder, ['B', 'A', 'C']);
  assert.deepEqual(directed.graph.edges, [edge('B', 'A')]);

  const diamond = analyzeDependencyGraph(graph(
    ['E', 'D', 'C', 'B', 'A'],
    [edge('C', 'D'), edge('A', 'C'), edge('B', 'D'), edge('A', 'B')],
  ));
  assert.deepEqual(diamond.topologicalOrder, ['A', 'B', 'C', 'D', 'E']);
  assert.deepEqual(diamond.graph.edges, [
    edge('A', 'B'),
    edge('A', 'C'),
    edge('B', 'D'),
    edge('C', 'D'),
  ]);

  const explicitOnly = analyzeDependencyGraph(graph(
    ['C', 'B', 'A'],
    [edge('B', 'C'), edge('A', 'B')],
  ));
  assert.deepEqual(explicitOnly.graph.edges, [edge('A', 'B'), edge('B', 'C')]);
  assert.deepEqual(explicitOnly.topologicalOrder, ['A', 'B', 'C']);
});

test('canonical node and edge ordering uses JavaScript lexical order, not locale order', () => {
  const expectedNodeIds = ['A', 'A-', 'A.', 'A0', 'A:', 'A_', 'Aa', 'a'];
  const result = analyzeDependencyGraph(graph(
    [...expectedNodeIds].reverse(),
    [edge('a', 'A_'), edge('A-', 'a'), edge('a', 'A.'), edge('A', 'a')],
  ));

  assert.deepEqual(result.graph.nodeIds, expectedNodeIds);
  assert.deepEqual(result.graph.edges, [
    edge('A', 'a'),
    edge('A-', 'a'),
    edge('a', 'A.'),
    edge('a', 'A_'),
  ]);
  assert.equal(new Set(result.topologicalOrder).size, expectedNodeIds.length);
  assert.equal(result.topologicalOrder.length, expectedNodeIds.length);
});

test('node, edge, record-key, and field-key permutations produce identical analysis', () => {
  const nodeIds = ['A', 'B', 'C', 'D'];
  const edges = [edge('B', 'A'), edge('B', 'C'), edge('A', 'D')];
  const expected = {
    contract: 'pm.dependency-analysis',
    version: 1,
    graph: {
      contract: 'pm.dependency-graph',
      version: 1,
      nodeIds: ['A', 'B', 'C', 'D'],
      edges: [edge('A', 'D'), edge('B', 'A'), edge('B', 'C')],
    },
    topologicalOrder: ['B', 'A', 'C', 'D'],
  };

  for (const nodeOrder of permutations(nodeIds)) {
    for (const edgeOrder of permutations(edges)) {
      const input = {
        edges: edgeOrder.map((item) => ({
          dependentId: item.dependentId,
          prerequisiteId: item.prerequisiteId,
        })),
        nodeIds: nodeOrder,
        version: 1,
        contract: 'pm.dependency-graph',
      };
      assert.deepEqual(analyzeDependencyGraph(input), expected);
    }
  }
});

test('self-dependencies and longer cycles throw only DEPENDENCY_CYCLE', () => {
  expectCycle(graph(['A'], [edge('A', 'A')]));
  expectCycle(graph(
    ['A', 'B', 'C', 'D'],
    [edge('A', 'B'), edge('B', 'C'), edge('C', 'B')],
  ));
});

test('a 1000-node chain succeeds iteratively and 1001 nodes are rejected', () => {
  const nodeIds = Array.from({length: 1000}, (_, index) => `N${String(index).padStart(4, '0')}`);
  const edges = Array.from({length: 999}, (_, index) => edge(nodeIds[index], nodeIds[index + 1]));
  const result = analyzeDependencyGraph(graph([...nodeIds].reverse(), [...edges].reverse()));

  assert.deepEqual(result.graph.nodeIds, nodeIds);
  assert.deepEqual(result.topologicalOrder, nodeIds);
  assert.equal(result.graph.edges.length, 999);

  const tooMany = Array.from({length: 1001}, (_, index) => `N${String(index).padStart(4, '0')}`);
  expectInvalid(graph(tooMany, []));
});

test('5000 unique acyclic edges succeed and 5001 edges are rejected', () => {
  const maximum = analyzeDependencyGraph(countedDag(5000));
  assert.equal(maximum.graph.edges.length, 5000);
  assert.equal(maximum.topologicalOrder.length, 101);
  assert.equal(new Set(maximum.topologicalOrder).size, 101);
  assert.deepEqual(maximum.topologicalOrder, maximum.graph.nodeIds);

  expectInvalid(countedDag(5001));
});

test('ID syntax accepts exact endpoints and rejects trimming, coercion, Unicode, and trailing newlines', () => {
  const maximumId = `A${'a'.repeat(79)}`;
  const accepted = analyzeDependencyGraph(graph(
    [maximumId, 'AazAZ09_.:-', 'a', 'A'],
    [],
  ));
  assert.deepEqual(accepted.graph.nodeIds, ['A', maximumId, 'AazAZ09_.:-', 'a']);

  const rejected = [
    '',
    '1A',
    '_A',
    '-A',
    ' A',
    'A ',
    'A/B',
    'A\\B',
    'A\tB',
    'A\n',
    'A\r\n',
    'Ä',
    'A😀',
    `A${'a'.repeat(80)}`,
    new String('A'),
    1,
    null,
  ];
  for (const id of rejected) expectInvalid(graph([id], []));
});

test('IDs and directed edges are unique and endpoints must exist, while case remains significant', () => {
  assert.deepEqual(
    analyzeDependencyGraph(graph(['a', 'A'], [])).graph.nodeIds,
    ['A', 'a'],
  );

  expectInvalid(graph(['A', 'A'], []));
  expectInvalid(graph(['A', 'B'], [edge('A', 'B'), edge('A', 'B')]));
  expectInvalid(graph(['A'], [edge('MissingPrerequisite', 'A')]));
  expectInvalid(graph(['A'], [edge('A', 'MissingDependent')]));
});

test('closed root and edge schemas reject unsupported contracts, missing or unknown keys, and wrong values', () => {
  const wrongContract = graph();
  wrongContract.contract = 'pm.other';
  const wrongVersion = graph();
  wrongVersion.version = 2;
  const stringVersion = graph();
  stringVersion.version = '1';
  const missingRoot = graph();
  delete missingRoot.edges;
  const extraRoot = graph();
  extraRoot.extra = true;
  const wrongNodes = graph();
  wrongNodes.nodeIds = {};
  const wrongEdges = graph();
  wrongEdges.edges = {};
  const missingEdgeField = graph(['A', 'B'], [{prerequisiteId: 'A'}]);
  const extraEdgeField = graph(['A', 'B'], [{prerequisiteId: 'A', dependentId: 'B', extra: true}]);
  const wrongEdgeValue = graph(['A', 'B'], [{prerequisiteId: 'A', dependentId: 2}]);

  for (const value of [
    null,
    [],
    new Map(),
    wrongContract,
    wrongVersion,
    stringVersion,
    missingRoot,
    extraRoot,
    wrongNodes,
    wrongEdges,
    missingEdgeField,
    extraEdgeField,
    wrongEdgeValue,
  ]) {
    expectInvalid(value);
  }

  const marker = 'DO_NOT_ECHO_THIS_VALUE';
  const marked = graph();
  marked.contract = marker;
  assert.doesNotMatch(expectInvalid(marked).message, new RegExp(marker));
});

test('ordinary and null-prototype frozen records are accepted with prototype-sensitive IDs', () => {
  const suppliedEdge = Object.assign(Object.create(null), {
    dependentId: 'toString',
    prerequisiteId: 'constructor',
  });
  const input = Object.assign(Object.create(null), {
    edges: [suppliedEdge],
    nodeIds: ['toString', 'constructor'],
    version: 1,
    contract: 'pm.dependency-graph',
  });
  Object.freeze(suppliedEdge);
  Object.freeze(input.edges);
  Object.freeze(input.nodeIds);
  Object.freeze(input);

  const result = analyzeDependencyGraph(input);
  assert.deepEqual(result.graph.nodeIds, ['constructor', 'toString']);
  assert.deepEqual(result.graph.edges, [edge('constructor', 'toString')]);
  assert.deepEqual(result.topologicalOrder, ['constructor', 'toString']);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.equal(Object.getPrototypeOf(result.graph), Object.prototype);
  assert.equal(Object.getPrototypeOf(result.graph.edges[0]), Object.prototype);
  assert.equal(Object.getPrototypeOf(result.graph.nodeIds), Array.prototype);
  assert.equal(Object.getPrototypeOf(result.graph.edges), Array.prototype);
});

test('symbols, non-enumerable fields, accessors, and custom record prototypes are rejected', () => {
  const rootSymbol = graph();
  rootSymbol[Symbol('extra')] = true;
  const rootHidden = graph();
  Object.defineProperty(rootHidden, 'hidden', {value: true});
  const rootNonEnumerable = graph();
  Object.defineProperty(rootNonEnumerable, 'contract', {
    value: 'pm.dependency-graph',
    enumerable: false,
  });
  const rootCustomPrototype = Object.assign(Object.create({custom: true}), graph());

  const edgeSymbolValue = edge('A', 'B');
  edgeSymbolValue[Symbol('extra')] = true;
  const edgeSymbol = graph(['A', 'B'], [edgeSymbolValue]);
  const hiddenEdgeValue = edge('A', 'B');
  Object.defineProperty(hiddenEdgeValue, 'hidden', {value: true});
  const edgeHidden = graph(['A', 'B'], [hiddenEdgeValue]);
  const customEdgeValue = Object.assign(Object.create({custom: true}), edge('A', 'B'));
  const edgeCustomPrototype = graph(['A', 'B'], [customEdgeValue]);

  for (const value of [
    rootSymbol,
    rootHidden,
    rootNonEnumerable,
    rootCustomPrototype,
    edgeSymbol,
    edgeHidden,
    edgeCustomPrototype,
  ]) {
    expectInvalid(value);
  }
});

test('root, array-index, and edge getters are rejected without being invoked', () => {
  let rootCalls = 0;
  const rootGetter = graph(['A'], []);
  Object.defineProperty(rootGetter, 'nodeIds', {
    enumerable: true,
    get() {
      rootCalls += 1;
      return ['A'];
    },
  });
  expectInvalid(rootGetter);
  assert.equal(rootCalls, 0);

  let indexCalls = 0;
  const getterIds = ['A'];
  Object.defineProperty(getterIds, '0', {
    enumerable: true,
    get() {
      indexCalls += 1;
      return 'A';
    },
  });
  expectInvalid(graph(getterIds, []));
  assert.equal(indexCalls, 0);

  let edgeCalls = 0;
  const getterEdge = edge('A', 'B');
  Object.defineProperty(getterEdge, 'dependentId', {
    enumerable: true,
    get() {
      edgeCalls += 1;
      return 'B';
    },
  });
  expectInvalid(graph(['A', 'B'], [getterEdge]));
  assert.equal(edgeCalls, 0);
});

test('arrays must be dense standard arrays with only enumerable data elements', () => {
  const sparseNodes = graph(new Array(1), []);
  const sparseEdges = graph(['A'], new Array(1));

  const extraProperty = graph(['A'], []);
  extraProperty.nodeIds.extra = true;
  const hiddenProperty = graph(['A'], []);
  Object.defineProperty(hiddenProperty.nodeIds, 'hidden', {value: true});
  const symbolProperty = graph(['A'], []);
  symbolProperty.nodeIds[Symbol('extra')] = true;

  const nonEnumerableElement = graph(['A'], []);
  Object.defineProperty(nonEnumerableElement.nodeIds, '0', {
    value: 'A',
    enumerable: false,
  });
  const customPrototype = graph(['A'], []);
  Object.setPrototypeOf(customPrototype.nodeIds, null);
  class CustomArray extends Array {}
  const subclass = graph(new CustomArray('A'), []);

  for (const value of [
    sparseNodes,
    sparseEdges,
    extraProperty,
    hiddenProperty,
    symbolProperty,
    nonEnumerableElement,
    customPrototype,
    subclass,
  ]) {
    expectInvalid(value);
  }
});

test('outputs are snapshots isolated from input mutation, output mutation, and later calls', () => {
  const suppliedEdge = edge('A', 'B');
  const input = graph(['B', 'A'], [suppliedEdge]);
  const first = analyzeDependencyGraph(input);
  const second = analyzeDependencyGraph(input);

  assert.notEqual(first, second);
  assert.notEqual(first.graph, second.graph);
  assert.notEqual(first.graph.nodeIds, second.graph.nodeIds);
  assert.notEqual(first.graph.edges, second.graph.edges);
  assert.notEqual(first.graph.edges[0], second.graph.edges[0]);
  assert.notEqual(first.topologicalOrder, second.topologicalOrder);
  assert.notEqual(first.graph.edges[0], suppliedEdge);

  first.graph.nodeIds[0] = 'ChangedNode';
  first.graph.edges[0].prerequisiteId = 'ChangedPrerequisite';
  first.topologicalOrder.reverse();
  assert.deepEqual(input, graph(['B', 'A'], [edge('A', 'B')]));
  assert.deepEqual(second, {
    contract: 'pm.dependency-analysis',
    version: 1,
    graph: {
      contract: 'pm.dependency-graph',
      version: 1,
      nodeIds: ['A', 'B'],
      edges: [edge('A', 'B')],
    },
    topologicalOrder: ['A', 'B'],
  });

  input.nodeIds[0] = 'C';
  suppliedEdge.dependentId = 'C';
  assert.deepEqual(second.graph.nodeIds, ['A', 'B']);
  assert.deepEqual(second.graph.edges, [edge('A', 'B')]);
  assert.deepEqual(second.topologicalOrder, ['A', 'B']);
});
