import test from 'node:test';
import assert from 'node:assert/strict';
import * as dependencyImpactModule from '../../src/dependency-impact.js';

const {analyzeDependencyImpact} = dependencyImpactModule;

const INVALID_MESSAGE = 'Invalid dependency impact argument';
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

function request(graphValue = graph(), changedNodeIds = []) {
  return {
    contract: 'pm.dependency-impact-request',
    version: 1,
    graph: graphValue,
    changedNodeIds,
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
  const error = captureFailure(() => analyzeDependencyImpact(value));
  assert.equal(error.code, 'INVALID_ARGUMENT');
  assert.equal(error.message, INVALID_MESSAGE);
  return error;
}

function expectCycle(value) {
  const error = captureFailure(() => analyzeDependencyImpact(value));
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

test('empty input returns the exact synchronous detached result shape', () => {
  assert.deepEqual(Object.keys(dependencyImpactModule), ['analyzeDependencyImpact']);
  assert.equal(typeof analyzeDependencyImpact, 'function');

  const input = request();
  const result = analyzeDependencyImpact(input);

  assert.equal(result instanceof Promise, false);
  assert.deepEqual(result, {
    contract: 'pm.dependency-impact',
    version: 1,
    graph: {
      contract: 'pm.dependency-graph',
      version: 1,
      nodeIds: [],
      edges: [],
    },
    changedNodeIds: [],
    impactedNodeIds: [],
  });
  assert.deepEqual(Reflect.ownKeys(result).sort(), [
    'changedNodeIds',
    'contract',
    'graph',
    'impactedNodeIds',
    'version',
  ]);
  assert.deepEqual(Reflect.ownKeys(result.graph).sort(), ['contract', 'edges', 'nodeIds', 'version']);
  assert.notEqual(result.graph, input.graph);
  assert.notEqual(result.graph.nodeIds, input.graph.nodeIds);
  assert.notEqual(result.graph.edges, input.graph.edges);
  assert.notEqual(result.changedNodeIds, input.changedNodeIds);
  assert.notEqual(result.changedNodeIds, result.impactedNodeIds);
});

test('chains, diamonds, overlap, disconnected nodes, and explicit-only direction are respected', () => {
  const chain = analyzeDependencyImpact(request(
    graph(['D', 'C', 'B', 'A'], [edge('C', 'D'), edge('A', 'B'), edge('B', 'C')]),
    ['B'],
  ));
  assert.deepEqual(chain.changedNodeIds, ['B']);
  assert.deepEqual(chain.impactedNodeIds, ['C', 'D']);

  const suppliedGraph = graph(
    ['Z', 'Parent.Child', 'Parent:Child', 'Parent', 'E', 'D', 'C', 'B', 'A'],
    [edge('C', 'E'), edge('C', 'D'), edge('B', 'D'), edge('A', 'C'), edge('A', 'B')],
  );
  const overlap = analyzeDependencyImpact(request(suppliedGraph, ['C', 'A']));
  assert.deepEqual(overlap.changedNodeIds, ['A', 'C']);
  assert.deepEqual(overlap.impactedNodeIds, ['B', 'D', 'E']);
  assert.equal(overlap.impactedNodeIds.includes('C'), false);

  const middle = analyzeDependencyImpact(request(suppliedGraph, ['C']));
  assert.deepEqual(middle.impactedNodeIds, ['D', 'E']);
  for (const upstreamOrUnrelated of ['A', 'B', 'Parent', 'Parent.Child', 'Parent:Child', 'Z']) {
    assert.equal(middle.impactedNodeIds.includes(upstreamOrUnrelated), false);
  }

  assert.deepEqual(
    analyzeDependencyImpact(request(suppliedGraph, ['Parent'])).impactedNodeIds,
    [],
    'identifier hierarchy must not imply an edge',
  );
  assert.deepEqual(analyzeDependencyImpact(request(suppliedGraph, [])).impactedNodeIds, []);
});

test('canonical graph and both ID lists use JavaScript lexical ordering', () => {
  const expectedNodeIds = ['A', 'A-', 'A.', 'A0', 'A:', 'A_', 'Aa', 'a'];
  const result = analyzeDependencyImpact(request(
    graph(
      [...expectedNodeIds].reverse(),
      [
        edge('a', 'A.'),
        edge('A-', 'Aa'),
        edge('A', 'a'),
        edge('A', 'A_'),
        edge('A', 'A:'),
        edge('A', 'A0'),
      ].reverse(),
    ),
    ['a', 'A-', 'A'],
  ));

  assert.deepEqual(result.graph.nodeIds, expectedNodeIds);
  assert.deepEqual(result.graph.edges, [
    edge('A', 'A0'),
    edge('A', 'A:'),
    edge('A', 'A_'),
    edge('A', 'a'),
    edge('A-', 'Aa'),
    edge('a', 'A.'),
  ]);
  assert.deepEqual(result.changedNodeIds, ['A', 'A-', 'a']);
  assert.deepEqual(result.impactedNodeIds, ['A.', 'A0', 'A:', 'A_', 'Aa']);
});

test('node, edge, changed-ID, record-key, and edge-field permutations are deterministic', () => {
  const nodeIds = ['A', 'B', 'C', 'D'];
  const edges = [edge('B', 'A'), edge('B', 'C'), edge('A', 'D')];
  const expected = {
    contract: 'pm.dependency-impact',
    version: 1,
    graph: {
      contract: 'pm.dependency-graph',
      version: 1,
      nodeIds: ['A', 'B', 'C', 'D'],
      edges: [edge('A', 'D'), edge('B', 'A'), edge('B', 'C')],
    },
    changedNodeIds: ['A', 'B'],
    impactedNodeIds: ['C', 'D'],
  };

  for (const nodeOrder of permutations(nodeIds)) {
    for (const edgeOrder of permutations(edges)) {
      for (const changedOrder of permutations(['A', 'B'])) {
        const input = {
          changedNodeIds: changedOrder,
          graph: {
            edges: edgeOrder.map((item) => ({
              dependentId: item.dependentId,
              prerequisiteId: item.prerequisiteId,
            })),
            nodeIds: nodeOrder,
            version: 1,
            contract: 'pm.dependency-graph',
          },
          version: 1,
          contract: 'pm.dependency-impact-request',
        };
        assert.deepEqual(analyzeDependencyImpact(input), expected);
      }
    }
  }
});

test('cycles are preserved, graph validation always runs, and validation order is stable', () => {
  const selfCycle = graph(['A'], [edge('A', 'A')]);
  expectCycle(request(selfCycle, []));

  const longerCycle = graph(
    ['A', 'B', 'C', 'D'],
    [edge('A', 'B'), edge('B', 'C'), edge('C', 'B')],
  );
  expectCycle(request(longerCycle, ['Missing']));

  expectInvalid(request(selfCycle, ['A', 'A']));
  expectInvalid(request(selfCycle, [' A']));
  expectInvalid(request(graph(['A'], []), ['Missing']));

  const malformedGraph = graph();
  malformedGraph.contract = 'DO_NOT_ECHO_GRAPH_VALUE';
  const error = expectInvalid(request(malformedGraph, []));
  assert.doesNotMatch(error.message, /DO_NOT_ECHO_GRAPH_VALUE/);
});

test('changed IDs use the exact graph ID syntax without trimming or coercion', () => {
  const maximumId = `A${'a'.repeat(79)}`;
  const acceptedIds = [maximumId, 'AazAZ09_.:-', 'a', 'A'];
  const accepted = analyzeDependencyImpact(request(graph([...acceptedIds].reverse(), []), acceptedIds));
  assert.deepEqual(accepted.graph.nodeIds, ['A', maximumId, 'AazAZ09_.:-', 'a']);
  assert.deepEqual(accepted.changedNodeIds, ['A', maximumId, 'AazAZ09_.:-', 'a']);
  assert.deepEqual(accepted.impactedNodeIds, []);

  const rejectedIds = [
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
    undefined,
  ];
  for (const id of rejectedIds) expectInvalid(request(graph(['A'], []), [id]));

  expectInvalid(request(graph(['A'], []), ['A', 'A']));
  assert.deepEqual(
    analyzeDependencyImpact(request(graph(['a', 'A'], []), ['a', 'A'])).changedNodeIds,
    ['A', 'a'],
  );

  const marker = 'MissingSensitiveIdentifier';
  const error = expectInvalid(request(graph(['A'], []), [marker]));
  assert.doesNotMatch(error.message, new RegExp(marker));
});

test('the request and graph schemas reject unsupported, missing, unknown, and malformed fields', () => {
  const wrongContract = request();
  wrongContract.contract = 'pm.other';
  const wrongVersion = request();
  wrongVersion.version = 2;
  const stringVersion = request();
  stringVersion.version = '1';
  const missingGraph = request();
  delete missingGraph.graph;
  const missingChanged = request();
  delete missingChanged.changedNodeIds;
  const extraRoot = request();
  extraRoot.extra = true;
  const rootSymbol = request();
  rootSymbol[Symbol('extra')] = true;
  const hiddenRoot = request();
  Object.defineProperty(hiddenRoot, 'hidden', {value: true});
  const nonEnumerableRoot = request();
  Object.defineProperty(nonEnumerableRoot, 'contract', {
    value: 'pm.dependency-impact-request',
    enumerable: false,
  });
  const customRoot = Object.assign(Object.create({custom: true}), request());
  const wrongGraphVersion = request();
  wrongGraphVersion.graph.version = 2;
  const missingGraphField = request();
  delete missingGraphField.graph.edges;
  const extraGraphField = request();
  extraGraphField.graph.extra = true;
  const graphSymbol = request();
  graphSymbol.graph[Symbol('extra')] = true;
  const customGraph = request(Object.assign(Object.create({custom: true}), graph()), []);
  const missingEdgeField = request(graph(['A', 'B'], [{prerequisiteId: 'A'}]), []);
  const extraEdgeField = request(graph(
    ['A', 'B'],
    [{prerequisiteId: 'A', dependentId: 'B', extra: true}],
  ), []);
  const wrongEdgeValue = request(graph(['A', 'B'], [{prerequisiteId: 'A', dependentId: 2}]), []);
  const customEdge = Object.assign(Object.create({custom: true}), edge('A', 'B'));

  for (const value of [
    undefined,
    null,
    false,
    1,
    'request',
    () => {},
    [],
    new Map(),
    wrongContract,
    wrongVersion,
    stringVersion,
    missingGraph,
    missingChanged,
    extraRoot,
    rootSymbol,
    hiddenRoot,
    nonEnumerableRoot,
    customRoot,
    wrongGraphVersion,
    missingGraphField,
    extraGraphField,
    graphSymbol,
    customGraph,
    missingEdgeField,
    extraEdgeField,
    wrongEdgeValue,
    request(new Date(), []),
    request(graph(['A', 'B'], [customEdge]), []),
  ]) {
    expectInvalid(value);
  }
});

test('ordinary and null-prototype frozen data are accepted with prototype-sensitive IDs', () => {
  const suppliedEdge = Object.freeze(Object.assign(Object.create(null), {
    dependentId: 'toString',
    prerequisiteId: 'constructor',
  }));
  const suppliedGraph = Object.assign(Object.create(null), {
    edges: Object.freeze([suppliedEdge]),
    nodeIds: Object.freeze(['toString', 'hasOwnProperty', 'constructor']),
    version: 1,
    contract: 'pm.dependency-graph',
  });
  Object.freeze(suppliedGraph);
  const suppliedRequest = Object.assign(Object.create(null), {
    changedNodeIds: Object.freeze(['constructor']),
    graph: suppliedGraph,
    version: 1,
    contract: 'pm.dependency-impact-request',
  });
  Object.freeze(suppliedRequest);

  const result = analyzeDependencyImpact(suppliedRequest);
  assert.deepEqual(result, {
    contract: 'pm.dependency-impact',
    version: 1,
    graph: {
      contract: 'pm.dependency-graph',
      version: 1,
      nodeIds: ['constructor', 'hasOwnProperty', 'toString'],
      edges: [edge('constructor', 'toString')],
    },
    changedNodeIds: ['constructor'],
    impactedNodeIds: ['toString'],
  });
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.equal(Object.getPrototypeOf(result.graph), Object.prototype);
  assert.equal(Object.getPrototypeOf(result.graph.edges[0]), Object.prototype);
  assert.equal(Object.getPrototypeOf(result.graph.nodeIds), Array.prototype);
  assert.equal(Object.getPrototypeOf(result.changedNodeIds), Array.prototype);
  assert.equal(Object.getPrototypeOf(result.impactedNodeIds), Array.prototype);
  assert.equal(suppliedEdge.dependentId, 'toString');
});

test('request, changed-index, graph, and edge accessors are rejected without invocation', () => {
  let requestGraphCalls = 0;
  const requestGraphGetter = request();
  Object.defineProperty(requestGraphGetter, 'graph', {
    enumerable: true,
    get() {
      requestGraphCalls += 1;
      return graph();
    },
  });
  expectInvalid(requestGraphGetter);
  assert.equal(requestGraphCalls, 0);

  let requestChangedCalls = 0;
  const requestChangedGetter = request();
  Object.defineProperty(requestChangedGetter, 'changedNodeIds', {
    enumerable: true,
    get() {
      requestChangedCalls += 1;
      return [];
    },
  });
  expectInvalid(requestChangedGetter);
  assert.equal(requestChangedCalls, 0);

  let changedIndexCalls = 0;
  const changedWithGetter = ['A'];
  Object.defineProperty(changedWithGetter, '0', {
    enumerable: true,
    get() {
      changedIndexCalls += 1;
      return 'A';
    },
  });
  expectInvalid(request(graph(['A'], []), changedWithGetter));
  assert.equal(changedIndexCalls, 0);

  let graphCalls = 0;
  const graphWithGetter = graph(['A'], []);
  Object.defineProperty(graphWithGetter, 'nodeIds', {
    enumerable: true,
    get() {
      graphCalls += 1;
      return ['A'];
    },
  });
  expectInvalid(request(graphWithGetter, []));
  assert.equal(graphCalls, 0);

  let edgeCalls = 0;
  const edgeWithGetter = edge('A', 'B');
  Object.defineProperty(edgeWithGetter, 'dependentId', {
    enumerable: true,
    get() {
      edgeCalls += 1;
      return 'B';
    },
  });
  expectInvalid(request(graph(['A', 'B'], [edgeWithGetter]), []));
  assert.equal(edgeCalls, 0);
});

test('changed and graph collections must be dense standard arrays with only data elements', () => {
  const sparseChanged = request(graph(['A'], []), new Array(1));
  const extraChanged = request(graph(['A'], []), ['A']);
  extraChanged.changedNodeIds.extra = true;
  const hiddenChanged = request(graph(['A'], []), ['A']);
  Object.defineProperty(hiddenChanged.changedNodeIds, 'hidden', {value: true});
  const symbolChanged = request(graph(['A'], []), ['A']);
  symbolChanged.changedNodeIds[Symbol('extra')] = true;
  const nonEnumerableChanged = request(graph(['A'], []), ['A']);
  Object.defineProperty(nonEnumerableChanged.changedNodeIds, '0', {
    value: 'A',
    enumerable: false,
  });
  const customPrototypeChanged = request(graph(['A'], []), ['A']);
  Object.setPrototypeOf(customPrototypeChanged.changedNodeIds, null);
  class CustomArray extends Array {}
  const subclassChanged = request(graph(['A'], []), new CustomArray('A'));

  const sparseGraphNodes = request(graph(new Array(1), []), []);
  const graphArraySymbol = request(graph(['A'], []), []);
  graphArraySymbol.graph.nodeIds[Symbol('extra')] = true;
  const edgeSymbolValue = edge('A', 'B');
  edgeSymbolValue[Symbol('extra')] = true;
  const edgeSymbol = request(graph(['A', 'B'], [edgeSymbolValue]), []);

  for (const value of [
    sparseChanged,
    extraChanged,
    hiddenChanged,
    symbolChanged,
    nonEnumerableChanged,
    customPrototypeChanged,
    subclassChanged,
    sparseGraphNodes,
    graphArraySymbol,
    edgeSymbol,
  ]) {
    expectInvalid(value);
  }
});

test('1000 changed IDs and a 1000-node chain succeed iteratively; 1001 entries are rejected', () => {
  const nodeIds = Array.from({length: 1000}, (_, index) => `N${String(index).padStart(4, '0')}`);
  const edges = Array.from({length: 999}, (_, index) => edge(nodeIds[index], nodeIds[index + 1]));
  const suppliedGraph = graph([...nodeIds].reverse(), [...edges].reverse());

  const traversed = analyzeDependencyImpact(request(suppliedGraph, [nodeIds[0]]));
  assert.deepEqual(traversed.graph.nodeIds, nodeIds);
  assert.equal(traversed.graph.edges.length, 999);
  assert.deepEqual(traversed.impactedNodeIds, nodeIds.slice(1));

  const maximumChanged = analyzeDependencyImpact(request(suppliedGraph, [...nodeIds].reverse()));
  assert.deepEqual(maximumChanged.changedNodeIds, nodeIds);
  assert.deepEqual(maximumChanged.impactedNodeIds, []);

  const tooMany = Array.from({length: 1001}, (_, index) => `N${String(index).padStart(4, '0')}`);
  expectInvalid(request(graph(), tooMany));
  expectInvalid(request(graph(tooMany, []), []));
});

test('the existing 5000-edge graph limit is preserved through the impact API', () => {
  const maximum = analyzeDependencyImpact(request(countedDag(5000), ['N000']));
  assert.equal(maximum.graph.edges.length, 5000);
  assert.deepEqual(
    maximum.impactedNodeIds,
    Array.from({length: 100}, (_, index) => `N${String(index + 1).padStart(3, '0')}`),
  );

  expectInvalid(request(countedDag(5001), []));
});

test('outputs are snapshots isolated from inputs, output mutation, and later calls', () => {
  const suppliedEdges = [edge('C', 'D'), edge('A', 'B'), edge('B', 'C')];
  const input = request(graph(['D', 'C', 'B', 'A'], suppliedEdges), ['B', 'A']);
  const first = analyzeDependencyImpact(input);
  const second = analyzeDependencyImpact(input);

  assert.deepEqual(input, request(
    graph(['D', 'C', 'B', 'A'], [edge('C', 'D'), edge('A', 'B'), edge('B', 'C')]),
    ['B', 'A'],
  ));
  assert.notEqual(first, second);
  assert.notEqual(first.graph, second.graph);
  assert.notEqual(first.graph.nodeIds, second.graph.nodeIds);
  assert.notEqual(first.graph.edges, second.graph.edges);
  assert.notEqual(first.graph.edges[0], second.graph.edges[0]);
  assert.notEqual(first.changedNodeIds, second.changedNodeIds);
  assert.notEqual(first.impactedNodeIds, second.impactedNodeIds);
  assert.notEqual(first.graph.edges[0], suppliedEdges[1]);
  assert.notEqual(first.changedNodeIds, input.changedNodeIds);

  first.contract = 'changed';
  first.graph.nodeIds[0] = 'ChangedNode';
  first.graph.edges[0].prerequisiteId = 'ChangedPrerequisite';
  first.changedNodeIds.reverse();
  first.impactedNodeIds.push('ChangedImpact');

  assert.deepEqual(second, {
    contract: 'pm.dependency-impact',
    version: 1,
    graph: {
      contract: 'pm.dependency-graph',
      version: 1,
      nodeIds: ['A', 'B', 'C', 'D'],
      edges: [edge('A', 'B'), edge('B', 'C'), edge('C', 'D')],
    },
    changedNodeIds: ['A', 'B'],
    impactedNodeIds: ['C', 'D'],
  });

  input.graph.nodeIds[0] = 'InputChangedNode';
  suppliedEdges[0].dependentId = 'InputChangedDependent';
  input.changedNodeIds[0] = 'D';
  assert.deepEqual(second.graph.nodeIds, ['A', 'B', 'C', 'D']);
  assert.deepEqual(second.graph.edges, [edge('A', 'B'), edge('B', 'C'), edge('C', 'D')]);
  assert.deepEqual(second.changedNodeIds, ['A', 'B']);
  assert.deepEqual(second.impactedNodeIds, ['C', 'D']);
});
