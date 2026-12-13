import { readDependencies } from "./dependency-store.js";

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function compareCodePoints(left, right) {
  const leftIterator = left[Symbol.iterator]();
  const rightIterator = right[Symbol.iterator]();
  while (true) {
    const leftPart = leftIterator.next();
    const rightPart = rightIterator.next();
    if (leftPart.done || rightPart.done) {
      if (leftPart.done && rightPart.done) return 0;
      return leftPart.done ? -1 : 1;
    }
    const leftCodePoint = leftPart.value.codePointAt(0);
    const rightCodePoint = rightPart.value.codePointAt(0);
    if (leftCodePoint < rightCodePoint) return -1;
    if (leftCodePoint > rightCodePoint) return 1;
  }
}

function buildTree(rows) {
  const byId = new Map();
  for (const row of rows) {
    byId.set(row.id, {
      id: row.id,
      title: row.title,
      state: row.state,
      parentId: row.parent_id,
      parent: null,
      children: [],
    });
  }

  const roots = [];
  for (const node of byId.values()) {
    if (node.parentId === null) {
      roots.push(node);
      continue;
    }
    const parent = byId.get(node.parentId);
    if (!parent) {
      throw codedError("INVALID_STATE", "plan tree contains an orphan node");
    }
    node.parent = parent;
    parent.children.push(node);
  }

  roots.sort((left, right) => compareCodePoints(left.id, right.id));
  for (const node of byId.values()) {
    node.children.sort((left, right) => compareCodePoints(left.id, right.id));
  }

  const complete = new Set();
  for (const node of byId.values()) {
    if (complete.has(node.id)) continue;
    const local = new Set();
    const path = [];
    let current = node;
    while (current !== null && !complete.has(current.id)) {
      if (local.has(current.id)) {
        throw codedError("TREE_CYCLE", "plan tree contains a cycle");
      }
      local.add(current.id);
      path.push(current.id);
      current = current.parent;
    }
    for (const id of path) complete.add(id);
  }

  const flat = [];
  const stack = [...roots].reverse();
  while (stack.length > 0) {
    const node = stack.pop();
    flat.push(node);
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      stack.push(node.children[index]);
    }
  }
  if (flat.length !== byId.size) {
    throw codedError("TREE_CYCLE", "plan tree contains a cycle");
  }
  return { byId, roots, flat };
}

function subtreePreorder(root) {
  const result = [];
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    result.push(node);
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      stack.push(node.children[index]);
    }
  }
  return result;
}

function ancestorIds(node) {
  const ids = [];
  let current = node;
  while (current !== null) {
    ids.push(current.id);
    current = current.parent;
  }
  return ids;
}

export function readNextTask(db, rootId, dependencyExtensionPresent) {
  const meta = db
    .prepare("SELECT revision FROM pm_project_meta WHERE id = 1")
    .get();
  const rows = db
    .prepare(`
      SELECT id, parent_id, title, state
      FROM pm_project_nodes
      ORDER BY id ASC
    `)
    .all();
  const tree = buildTree(rows);
  if (rootId !== null && !tree.byId.has(rootId)) {
    throw codedError("NOT_FOUND", "root node was not found");
  }

  const preorder = rootId === null
    ? tree.flat
    : subtreePreorder(tree.byId.get(rootId));
  const leaves = preorder.filter(
    (node) =>
      node.children.length === 0 &&
      (node.state === "in_progress" || node.state === "planned"),
  );
  const candidates = [
    ...leaves.filter((node) => node.state === "in_progress"),
    ...leaves.filter((node) => node.state === "planned"),
  ];

  const openQuestionsByNode = new Map();
  for (const row of db
    .prepare(`
      SELECT nq.node_id, nq.question_id
      FROM pm_project_node_questions nq
      JOIN pm_project_questions q ON q.id = nq.question_id
      WHERE q.state = 'open'
      ORDER BY nq.node_id ASC, nq.question_id ASC
    `)
    .all()) {
    if (!openQuestionsByNode.has(row.node_id)) {
      openQuestionsByNode.set(row.node_id, []);
    }
    openQuestionsByNode.get(row.node_id).push(row.question_id);
  }

  const dependencies = readDependencies(db, dependencyExtensionPresent);
  const dependenciesByNode = new Map();
  for (const edge of dependencies.edges) {
    if (!dependenciesByNode.has(edge.dependentId)) {
      dependenciesByNode.set(edge.dependentId, []);
    }
    dependenciesByNode.get(edge.dependentId).push(edge.prerequisiteId);
  }

  const evaluated = candidates.map((node) => {
    const ancestors = ancestorIds(node);
    const openQuestionIds = [...new Set(
      ancestors.flatMap((id) => openQuestionsByNode.get(id) ?? []),
    )].sort(compareCodePoints);
    const waitsFor = [...new Set(
      ancestors
        .flatMap((id) => dependenciesByNode.get(id) ?? [])
        .filter((id) => tree.byId.get(id)?.state !== "done"),
    )].sort(compareCodePoints);
    return { node, openQuestionIds, waitsFor };
  });
  const ready = evaluated.filter(
    (candidate) =>
      candidate.openQuestionIds.length === 0 && candidate.waitsFor.length === 0,
  );
  const skipped = evaluated.filter(
    (candidate) =>
      candidate.openQuestionIds.length > 0 || candidate.waitsFor.length > 0,
  );

  const fact = db
    .prepare(`
      SELECT value, certainty, input_id
      FROM pm_project_facts
      WHERE key = 'pm.autoContinue'
    `)
    .get();
  const first = ready[0]?.node ?? null;

  return {
    revision: meta.revision,
    rootId,
    autoContinue: {
      enabled: fact?.certainty === "confirmed" && fact.value === "on",
      inputId: fact?.input_id ?? null,
    },
    task: first === null
      ? null
      : {
          id: first.id,
          title: first.title,
          state: first.state,
          parentId: first.parentId,
        },
    counts: {
      pending: evaluated.length,
      ready: ready.length,
      skipped: skipped.length,
    },
    skipped: skipped.slice(0, 20).map((candidate) => ({
      id: candidate.node.id,
      title: candidate.node.title,
      state: candidate.node.state,
      openQuestionIds: candidate.openQuestionIds,
      waitsFor: candidate.waitsFor,
    })),
  };
}
