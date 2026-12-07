const INVALID_ARGUMENT = 'INVALID_ARGUMENT';
const DEPENDENCY_CYCLE = 'DEPENDENCY_CYCLE';
const MAX_NODE_IDS = 1000;
const MAX_EDGES = 5000;
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}(?![\s\S])/;
const ROOT_KEYS = ['contract', 'version', 'nodeIds', 'edges'];
const EDGE_KEYS = ['prerequisiteId', 'dependentId'];
const VALIDATION_FAILURE = Symbol('validationFailure');

function failValidation() {
  throw VALIDATION_FAILURE;
}

function failure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalidArgument() {
  return failure(INVALID_ARGUMENT, 'Invalid dependency graph argument');
}

function dependencyCycle() {
  return failure(DEPENDENCY_CYCLE, 'Dependency graph contains a cycle');
}

function inspectRecord(value, expectedKeys) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) failValidation();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) failValidation();

  const keys = Reflect.ownKeys(value);
  if (keys.length !== expectedKeys.length) failValidation();
  const expected = new Set(expectedKeys);
  const descriptors = new Map();

  for (const key of keys) {
    if (typeof key !== 'string' || !expected.has(key)) failValidation();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) failValidation();
    descriptors.set(key, descriptor);
  }

  return expectedKeys.map((key) => descriptors.get(key).value);
}

function inspectArray(value, maximum) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) failValidation();

  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== 'string')) failValidation();
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
  if (!lengthDescriptor || lengthDescriptor.enumerable || !Object.hasOwn(lengthDescriptor, 'value')) {
    failValidation();
  }

  const length = lengthDescriptor.value;
  if (!Number.isInteger(length) || length < 0 || length > maximum || keys.length !== length + 1) {
    failValidation();
  }

  const keySet = new Set(keys);
  if (!keySet.has('length')) failValidation();
  const descriptors = new Array(length);
  for (let index = 0; index < length; index += 1) {
    const key = String(index);
    if (!keySet.has(key)) failValidation();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) failValidation();
    descriptors[index] = descriptor;
  }

  return descriptors.map((descriptor) => descriptor.value);
}

function validateId(value) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) failValidation();
  return value;
}

function validateGraph(value) {
  const [contract, version, nodeIdsValue, edgesValue] = inspectRecord(value, ROOT_KEYS);
  if (contract !== 'pm.dependency-graph' || version !== 1) failValidation();

  const suppliedNodeIds = inspectArray(nodeIdsValue, MAX_NODE_IDS);
  const nodeIds = [];
  const nodeSet = new Set();
  for (const suppliedId of suppliedNodeIds) {
    const id = validateId(suppliedId);
    if (nodeSet.has(id)) failValidation();
    nodeSet.add(id);
    nodeIds.push(id);
  }

  const suppliedEdges = inspectArray(edgesValue, MAX_EDGES);
  const edges = [];
  const seenEdges = new Map();
  for (const suppliedEdge of suppliedEdges) {
    const [prerequisiteValue, dependentValue] = inspectRecord(suppliedEdge, EDGE_KEYS);
    const prerequisiteId = validateId(prerequisiteValue);
    const dependentId = validateId(dependentValue);
    if (!nodeSet.has(prerequisiteId) || !nodeSet.has(dependentId)) failValidation();

    let dependents = seenEdges.get(prerequisiteId);
    if (dependents === undefined) {
      dependents = new Set();
      seenEdges.set(prerequisiteId, dependents);
    }
    if (dependents.has(dependentId)) failValidation();
    dependents.add(dependentId);
    edges.push({prerequisiteId, dependentId});
  }

  nodeIds.sort(compareIds);
  edges.sort((left, right) => compareIds(left.prerequisiteId, right.prerequisiteId) ||
    compareIds(left.dependentId, right.dependentId));

  return {
    contract: 'pm.dependency-graph',
    version: 1,
    nodeIds,
    edges,
  };
}

function compareIds(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function pushHeap(heap, id) {
  let index = heap.length;
  heap.push(id);
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    if (compareIds(heap[parent], id) <= 0) break;
    heap[index] = heap[parent];
    index = parent;
  }
  heap[index] = id;
}

function popHeap(heap) {
  const smallest = heap[0];
  const last = heap.pop();
  if (heap.length === 0) return smallest;

  let index = 0;
  while (true) {
    const left = index * 2 + 1;
    if (left >= heap.length) break;
    const right = left + 1;
    const child = right < heap.length && compareIds(heap[right], heap[left]) < 0 ? right : left;
    if (compareIds(last, heap[child]) <= 0) break;
    heap[index] = heap[child];
    index = child;
  }
  heap[index] = last;
  return smallest;
}

function topologicalOrder(graph) {
  const indegree = new Map();
  const outgoing = new Map();
  for (const id of graph.nodeIds) {
    indegree.set(id, 0);
    outgoing.set(id, []);
  }
  for (const edge of graph.edges) {
    outgoing.get(edge.prerequisiteId).push(edge.dependentId);
    indegree.set(edge.dependentId, indegree.get(edge.dependentId) + 1);
  }

  const available = [];
  for (const id of graph.nodeIds) {
    if (indegree.get(id) === 0) pushHeap(available, id);
  }

  const order = [];
  while (available.length > 0) {
    const id = popHeap(available);
    order.push(id);
    for (const dependentId of outgoing.get(id)) {
      const remaining = indegree.get(dependentId) - 1;
      indegree.set(dependentId, remaining);
      if (remaining === 0) pushHeap(available, dependentId);
    }
  }

  if (order.length !== graph.nodeIds.length) throw dependencyCycle();
  return order;
}

/**
 * Validates and deterministically analyzes only the explicitly supplied v1 dependency DAG.
 * This pure API performs no I/O, inference, scheduling, progress, or authorization work.
 */
export function analyzeDependencyGraph(value) {
  let graph;
  try {
    graph = validateGraph(value);
  } catch {
    throw invalidArgument();
  }

  return {
    contract: 'pm.dependency-analysis',
    version: 1,
    graph,
    topologicalOrder: topologicalOrder(graph),
  };
}
