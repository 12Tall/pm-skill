import {analyzeDependencyGraph} from './dependency-graph.js';

const INVALID_ARGUMENT = 'INVALID_ARGUMENT';
const DEPENDENCY_CYCLE = 'DEPENDENCY_CYCLE';
const MAX_CHANGED_NODE_IDS = 1000;
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}(?![\s\S])/;
const ROOT_KEYS = ['contract', 'version', 'graph', 'changedNodeIds'];
const VALIDATION_FAILURE = Symbol('validationFailure');

function failValidation() {
  throw VALIDATION_FAILURE;
}

function invalidArgument() {
  const error = new Error('Invalid dependency impact argument');
  error.code = INVALID_ARGUMENT;
  return error;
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

function compareIds(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function validateRequest(value) {
  const [contract, version, graph, changedNodeIdsValue] = inspectRecord(value, ROOT_KEYS);
  if (contract !== 'pm.dependency-impact-request' || version !== 1) failValidation();

  const suppliedChangedNodeIds = inspectArray(changedNodeIdsValue, MAX_CHANGED_NODE_IDS);
  const changedNodeIds = [];
  const changedNodeSet = new Set();
  for (const suppliedId of suppliedChangedNodeIds) {
    const id = validateId(suppliedId);
    if (changedNodeSet.has(id)) failValidation();
    changedNodeSet.add(id);
    changedNodeIds.push(id);
  }
  changedNodeIds.sort(compareIds);

  return {graph, changedNodeIds};
}

function analyzeGraph(value) {
  try {
    return analyzeDependencyGraph(value).graph;
  } catch (error) {
    if (error?.code === DEPENDENCY_CYCLE) throw error;
    throw invalidArgument();
  }
}

function downstreamImpact(graph, changedNodeIds) {
  const outgoing = new Map();
  for (const nodeId of graph.nodeIds) outgoing.set(nodeId, []);
  for (const edge of graph.edges) outgoing.get(edge.prerequisiteId).push(edge.dependentId);

  const changedNodeSet = new Set(changedNodeIds);
  const reachableNodeIds = new Set(changedNodeIds);
  const pending = [...changedNodeIds];

  while (pending.length > 0) {
    const nodeId = pending.pop();
    for (const dependentId of outgoing.get(nodeId)) {
      if (reachableNodeIds.has(dependentId)) continue;
      reachableNodeIds.add(dependentId);
      pending.push(dependentId);
    }
  }

  const impactedNodeIds = [];
  for (const nodeId of reachableNodeIds) {
    if (!changedNodeSet.has(nodeId)) impactedNodeIds.push(nodeId);
  }
  impactedNodeIds.sort(compareIds);
  return impactedNodeIds;
}

/**
 * Reports potential downstream exposure within the explicitly supplied graph.
 * It does not confirm business impact or make an execution decision.
 */
export function analyzeDependencyImpact(value) {
  let request;
  try {
    request = validateRequest(value);
  } catch {
    throw invalidArgument();
  }

  const graph = analyzeGraph(request.graph);
  const nodeSet = new Set(graph.nodeIds);
  for (const changedNodeId of request.changedNodeIds) {
    if (!nodeSet.has(changedNodeId)) throw invalidArgument();
  }

  return {
    contract: 'pm.dependency-impact',
    version: 1,
    graph,
    changedNodeIds: request.changedNodeIds,
    impactedNodeIds: downstreamImpact(graph, request.changedNodeIds),
  };
}
