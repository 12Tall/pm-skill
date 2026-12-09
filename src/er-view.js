import { invalidKeysMessage } from "./key-errors.js";
import { createHash } from "node:crypto";

const SNAPSHOT_KEYS = [
  "contract",
  "version",
  "name",
  "excluded",
  "views",
  "tables",
  "foreignKeys",
  "logicalRelations",
];
const TABLE_KEYS = ["name", "kind", "columns", "uniques"];
const COLUMN_KEYS = [
  "name",
  "type",
  "nullable",
  "primaryKey",
  "generated",
];
const FOREIGN_KEY_KEYS = [
  "from",
  "columns",
  "to",
  "toColumns",
  "resolved",
  "nullable",
  "childUnique",
  "onUpdate",
  "onDelete",
];
const LOGICAL_RELATION_KEYS = [
  "from",
  "columns",
  "to",
  "toColumns",
  "label",
];
const MAX_TABLES = 500;
const MAX_COLUMNS = 10000;
const MAX_LOGICAL_RELATIONS = 1000;

export function layoutErDiagram(input) {
  const MARGIN = 24;
  const NODE_GAP = 56;
  const CORRIDOR_PADDING = 24;
  const LANE_GAP = 24;
  const BOTTOM_LANE_GAP = 30;

  function fail(message) {
    throw new TypeError(`invalid ER layout input: ${message}`);
  }

  function finite(value, name, { positive = false } = {}) {
    if (!Number.isFinite(value) || (positive && value <= 0)) fail(name);
    return value;
  }

  function idKey(value, name) {
    if (typeof value === "string") return `s:${value}`;
    if (Number.isSafeInteger(value)) return `n:${value}`;
    fail(name);
  }

  function compareNode(left, right) {
    return left.order - right.order || left.sourceIndex - right.sourceIndex;
  }

  function compareEdge(left, right) {
    return left.order - right.order || left.sourceIndex - right.sourceIndex;
  }

  function rectanglesOverlap(left, right, padding = 0) {
    return (
      left.x < right.x + right.width + padding &&
      right.x < left.x + left.width + padding &&
      left.y < right.y + right.height + padding &&
      right.y < left.y + left.height + padding
    );
  }

  function appendPoint(points, point) {
    const previous = points.at(-1);
    if (!previous || previous.x !== point.x || previous.y !== point.y) {
      points.push(point);
    }
  }

  function shiftedPort(value, height) {
    return Math.max(12, Math.min(height - 10, value));
  }

  function pathFromPoints(points) {
    return points
      .map((point, index) => `${index === 0 ? "M" : "L"} ${point.x} ${point.y}`)
      .join(" ");
  }

  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    fail("root");
  }
  if (!Array.isArray(input.nodes) || !Array.isArray(input.edges)) {
    fail("arrays");
  }

  const nodes = input.nodes.map((value, sourceIndex) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      fail(`nodes[${sourceIndex}]`);
    }
    const key = idKey(value.id, `nodes[${sourceIndex}].id`);
    const order = value.order === undefined ? sourceIndex : value.order;
    if (!Number.isSafeInteger(order) || order < 0) {
      fail(`nodes[${sourceIndex}].order`);
    }
    return {
      id: value.id,
      key,
      order,
      sourceIndex,
      width: finite(value.width, `nodes[${sourceIndex}].width`, { positive: true }),
      height: finite(value.height, `nodes[${sourceIndex}].height`, { positive: true }),
      connected: false,
      layer: null,
      x: 0,
      y: 0,
    };
  });
  const nodeByKey = new Map();
  for (const node of nodes) {
    if (nodeByKey.has(node.key)) fail("duplicate node id");
    nodeByKey.set(node.key, node);
  }

  const edges = input.edges.map((value, sourceIndex) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      fail(`edges[${sourceIndex}]`);
    }
    const key = idKey(value.id, `edges[${sourceIndex}].id`);
    const fromKey = idKey(value.from, `edges[${sourceIndex}].from`);
    const from = nodeByKey.get(fromKey);
    if (!from) fail(`edges[${sourceIndex}].from`);
    let to = null;
    let toKey = null;
    if (value.to !== null && value.to !== undefined) {
      toKey = idKey(value.to, `edges[${sourceIndex}].to`);
      to = nodeByKey.get(toKey) ?? null;
      if (!to) fail(`edges[${sourceIndex}].to`);
    }
    const order = value.order === undefined ? sourceIndex : value.order;
    if (!Number.isSafeInteger(order) || order < 0) {
      fail(`edges[${sourceIndex}].order`);
    }
    return {
      id: value.id,
      key,
      order,
      sourceIndex,
      from,
      to,
      fromY: shiftedPort(
        finite(value.fromY, `edges[${sourceIndex}].fromY`),
        from.height,
      ),
      toY: to === null
        ? null
        : shiftedPort(
            finite(value.toY, `edges[${sourceIndex}].toY`),
            to.height,
          ),
      labelWidth: finite(
        value.labelWidth,
        `edges[${sourceIndex}].labelWidth`,
        { positive: true },
      ),
      labelHeight: finite(
        value.labelHeight,
        `edges[${sourceIndex}].labelHeight`,
        { positive: true },
      ),
      points: [],
      label: null,
      parallelOffset: 0,
    };
  });
  const edgeKeys = new Set();
  for (const edge of edges) {
    if (edgeKeys.has(edge.key)) fail("duplicate edge id");
    edgeKeys.add(edge.key);
    edge.from.connected = true;
    if (edge.to) edge.to.connected = true;
  }

  if (nodes.length === 0) {
    return {
      width: 320,
      height: 140,
      margin: MARGIN,
      nodes: [],
      edges: [],
      isolatedLabel: null,
    };
  }

  const connected = nodes.filter((node) => node.connected).sort(compareNode);
  const isolated = nodes.filter((node) => !node.connected).sort(compareNode);
  const adjacency = new Map(connected.map((node) => [node.key, []]));
  const neighbors = new Map(connected.map((node) => [node.key, []]));
  for (const edge of edges) {
    if (!edge.to) continue;
    adjacency.get(edge.from.key).push(edge.to);
    neighbors.get(edge.from.key).push(edge.to);
    neighbors.get(edge.to.key).push(edge.from);
  }
  for (const values of adjacency.values()) {
    values.sort(compareNode);
  }
  for (const values of neighbors.values()) {
    values.sort(compareNode);
  }

  let visitIndex = 0;
  const stack = [];
  const onStack = new Set();
  const indexByKey = new Map();
  const lowByKey = new Map();
  const components = [];

  function visit(node) {
    indexByKey.set(node.key, visitIndex);
    lowByKey.set(node.key, visitIndex);
    visitIndex += 1;
    stack.push(node);
    onStack.add(node.key);
    for (const next of adjacency.get(node.key)) {
      if (!indexByKey.has(next.key)) {
        visit(next);
        lowByKey.set(
          node.key,
          Math.min(lowByKey.get(node.key), lowByKey.get(next.key)),
        );
      } else if (onStack.has(next.key)) {
        lowByKey.set(
          node.key,
          Math.min(lowByKey.get(node.key), indexByKey.get(next.key)),
        );
      }
    }
    if (lowByKey.get(node.key) !== indexByKey.get(node.key)) return;
    const members = [];
    while (stack.length > 0) {
      const member = stack.pop();
      onStack.delete(member.key);
      members.push(member);
      if (member.key === node.key) break;
    }
    members.sort(compareNode);
    components.push({
      members,
      order: members[0].order,
      sourceIndex: members[0].sourceIndex,
      base: 0,
      outgoing: new Set(),
      indegree: 0,
    });
  }

  for (const node of connected) {
    if (!indexByKey.has(node.key)) visit(node);
  }
  const componentByNode = new Map();
  components.forEach((component, componentIndex) => {
    component.index = componentIndex;
    for (const node of component.members) componentByNode.set(node.key, component);
  });
  for (const edge of edges) {
    if (!edge.to) continue;
    const fromComponent = componentByNode.get(edge.from.key);
    const toComponent = componentByNode.get(edge.to.key);
    if (fromComponent === toComponent || fromComponent.outgoing.has(toComponent)) {
      continue;
    }
    fromComponent.outgoing.add(toComponent);
    toComponent.indegree += 1;
  }
  const compareComponent = (left, right) =>
    left.order - right.order || left.sourceIndex - right.sourceIndex;
  const ready = components.filter(({ indegree }) => indegree === 0).sort(compareComponent);
  const topological = [];
  while (ready.length > 0) {
    const component = ready.shift();
    topological.push(component);
    const outgoing = [...component.outgoing].sort(compareComponent);
    for (const next of outgoing) {
      next.base = Math.max(next.base, component.base + component.members.length);
      next.indegree -= 1;
      if (next.indegree === 0) {
        ready.push(next);
        ready.sort(compareComponent);
      }
    }
  }
  if (topological.length !== components.length) fail("component graph");
  for (const component of topological) {
    component.members.forEach((node, offset) => {
      node.layer = component.base + offset;
    });
  }

  const rawLayerValues = [...new Set(connected.map(({ layer }) => layer))]
    .sort((left, right) => left - right);
  const compactLayer = new Map(rawLayerValues.map((value, index) => [value, index]));
  const layerCount = rawLayerValues.length;
  const layers = Array.from({ length: layerCount }, () => []);
  for (const node of connected) {
    node.layer = compactLayer.get(node.layer);
    layers[node.layer].push(node);
  }
  for (const layer of layers) layer.sort(compareNode);

  function positions() {
    const result = new Map();
    layers.forEach((layer) => {
      const denominator = Math.max(1, layer.length);
      layer.forEach((node, index) => {
        result.set(node.key, (index + 0.5) / denominator);
      });
    });
    return result;
  }

  for (let pass = 0; pass < 8; pass += 1) {
    const forward = pass % 2 === 0;
    const layerIndexes = Array.from({ length: layerCount }, (_, index) => index);
    if (!forward) layerIndexes.reverse();
    let currentPositions = positions();
    for (const layerIndex of layerIndexes) {
      const previous = new Map(
        layers[layerIndex].map((node, index) => [node.key, index]),
      );
      const score = (node) => {
        const preferred = neighbors.get(node.key).filter((neighbor) =>
          forward ? neighbor.layer < layerIndex : neighbor.layer > layerIndex,
        );
        const values = preferred.length > 0 ? preferred : neighbors.get(node.key);
        if (values.length === 0) return null;
        return values.reduce(
          (sum, neighbor) => sum + currentPositions.get(neighbor.key),
          0,
        ) / values.length;
      };
      const scoreByKey = new Map(
        layers[layerIndex].map((node) => [node.key, score(node)]),
      );
      layers[layerIndex].sort((left, right) => {
        const leftScore = scoreByKey.get(left.key);
        const rightScore = scoreByKey.get(right.key);
        if (leftScore !== null && rightScore !== null && leftScore !== rightScore) {
          return leftScore - rightScore;
        }
        if (leftScore === null && rightScore !== null) return 1;
        if (leftScore !== null && rightScore === null) return -1;
        return previous.get(left.key) - previous.get(right.key) || compareNode(left, right);
      });
      currentPositions = positions();
    }
  }

  const pairGroups = new Map();
  for (const edge of edges) {
    const targetKey = edge.to?.key ?? `missing:${edge.sourceIndex}`;
    const pairKey = edge.to && edge.from.order > edge.to.order
      ? `${targetKey}|${edge.from.key}`
      : `${edge.from.key}|${targetKey}`;
    const values = pairGroups.get(pairKey) ?? [];
    values.push(edge);
    pairGroups.set(pairKey, values);
  }
  for (const values of pairGroups.values()) {
    values.sort(compareEdge);
    values.forEach((edge, index) => {
      edge.parallelOffset = (index - (values.length - 1) / 2) * 10;
    });
  }

  const corridorRequests = new Map();
  function request(corridor, edge, role, carriesLabel = false) {
    const values = corridorRequests.get(corridor) ?? [];
    const entry = { edge, role, carriesLabel, slot: 0, total: 0, x: 0 };
    values.push(entry);
    corridorRequests.set(corridor, values);
    return entry;
  }

  const routePlan = new Map();
  for (const edge of edges) {
    if (edge.to === null) {
      routePlan.set(edge.key, {
        type: "missing",
        route: request(edge.from.layer, edge, "route", true),
      });
      continue;
    }
    const difference = edge.to.layer - edge.from.layer;
    if (Math.abs(difference) === 1) {
      routePlan.set(edge.key, {
        type: "adjacent",
        route: request(Math.min(edge.from.layer, edge.to.layer), edge, "route", true),
      });
    } else if (difference === 0) {
      routePlan.set(edge.key, {
        type: edge.from === edge.to ? "self" : "same",
        route: request(edge.from.layer, edge, "route", true),
      });
    } else {
      const forward = difference > 0;
      routePlan.set(edge.key, {
        type: "spanning",
        source: request(
          forward ? edge.from.layer : edge.from.layer - 1,
          edge,
          "source",
        ),
        target: request(
          forward ? edge.to.layer - 1 : edge.to.layer,
          edge,
          "target",
        ),
      });
    }
  }

  for (const values of corridorRequests.values()) {
    values.sort((left, right) => compareEdge(left.edge, right.edge) ||
      (left.role === right.role ? 0 : left.role < right.role ? -1 : 1));
    values.forEach((entry, index) => {
      entry.slot = index;
      entry.total = values.length;
    });
  }

  const layerWidths = layers.map((layer) =>
    Math.max(...layer.map(({ width }) => width)));
  const internalGapWidths = Array.from(
    { length: Math.max(0, layerCount - 1) },
    (_, corridor) => {
      const requests = corridorRequests.get(corridor) ?? [];
      const labelWidth = Math.max(
        0,
        ...requests.filter(({ carriesLabel }) => carriesLabel)
          .map(({ edge }) => edge.labelWidth),
      );
      return Math.max(
        150,
        labelWidth + CORRIDOR_PADDING * 2 + 16,
        CORRIDOR_PADDING * 2 + Math.max(0, requests.length - 1) * LANE_GAP + 24,
      );
    },
  );
  const leftRequests = corridorRequests.get(-1) ?? [];
  const rightRequests = corridorRequests.get(layerCount - 1) ?? [];
  const outerLeftWidth = leftRequests.length === 0
    ? 0
    : Math.max(90, CORRIDOR_PADDING * 2 + leftRequests.length * LANE_GAP);
  const rightLabelWidth = Math.max(
    0,
    ...rightRequests.filter(({ carriesLabel }) => carriesLabel)
      .map(({ edge }) => edge.labelWidth),
  );
  const outerRightWidth = rightRequests.length === 0
    ? 0
    : Math.max(
        100,
        rightLabelWidth + CORRIDOR_PADDING * 2 + 70,
        CORRIDOR_PADDING * 2 + rightRequests.length * LANE_GAP + 64,
      );

  let x = MARGIN + outerLeftWidth;
  const layerX = [];
  for (let layerIndex = 0; layerIndex < layerCount; layerIndex += 1) {
    layerX[layerIndex] = x;
    x += layerWidths[layerIndex];
    if (layerIndex < layerCount - 1) x += internalGapWidths[layerIndex];
  }
  const connectedRight = layerCount === 0 ? MARGIN : x;

  function assignCorridor(corridor, left, width) {
    const requests = corridorRequests.get(corridor) ?? [];
    requests.forEach((entry, index) => {
      const usable = Math.max(1, width - CORRIDOR_PADDING * 2);
      entry.x = left + CORRIDOR_PADDING + usable * (index + 1) / (requests.length + 1);
    });
  }
  if (outerLeftWidth > 0) assignCorridor(-1, MARGIN, outerLeftWidth);
  for (let corridor = 0; corridor < layerCount - 1; corridor += 1) {
    assignCorridor(
      corridor,
      layerX[corridor] + layerWidths[corridor],
      internalGapWidths[corridor],
    );
  }
  if (outerRightWidth > 0) {
    assignCorridor(layerCount - 1, connectedRight, outerRightWidth);
  }

  const layerHeights = layers.map((layer) =>
    layer.reduce((sum, node) => sum + node.height, 0) +
      Math.max(0, layer.length - 1) * NODE_GAP);
  const connectedHeight = Math.max(0, ...layerHeights);
  for (let layerIndex = 0; layerIndex < layerCount; layerIndex += 1) {
    let y = MARGIN + (connectedHeight - layerHeights[layerIndex]) / 2;
    for (const node of layers[layerIndex]) {
      node.x = layerX[layerIndex];
      node.y = y;
      y += node.height + NODE_GAP;
    }
  }
  const connectedBottom = MARGIN + connectedHeight;
  const spanning = edges.filter((edge) => routePlan.get(edge.key).type === "spanning")
    .sort(compareEdge);
  const bottomLaneByEdge = new Map(
    spanning.map((edge, index) => [
      edge.key,
      connectedBottom + 36 + index * BOTTOM_LANE_GAP,
    ]),
  );

  function horizontalDirection(from, to) {
    return to.layer > from.layer ? 1 : -1;
  }

  for (const edge of [...edges].sort(compareEdge)) {
    const plan = routePlan.get(edge.key);
    const sourceY = edge.from.y + edge.fromY;
    const targetY = edge.to === null ? null : edge.to.y + edge.toY;
    const points = [];
    if (plan.type === "missing") {
      const start = { x: edge.from.x + edge.from.width, y: sourceY };
      const offsetY = sourceY + edge.parallelOffset;
      appendPoint(points, start);
      appendPoint(points, { x: start.x + 14, y: sourceY });
      appendPoint(points, { x: start.x + 14, y: offsetY });
      appendPoint(points, { x: plan.route.x, y: offsetY });
      appendPoint(points, { x: plan.route.x, y: offsetY + 64 });
    } else if (plan.type === "adjacent") {
      const direction = horizontalDirection(edge.from, edge.to);
      const start = {
        x: direction > 0 ? edge.from.x + edge.from.width : edge.from.x,
        y: sourceY,
      };
      const end = {
        x: direction > 0 ? edge.to.x : edge.to.x + edge.to.width,
        y: targetY,
      };
      const sourceBendX = start.x + direction * 14;
      const targetBendX = end.x - direction * 14;
      appendPoint(points, start);
      appendPoint(points, { x: sourceBendX, y: sourceY });
      appendPoint(points, { x: sourceBendX, y: sourceY + edge.parallelOffset });
      appendPoint(points, { x: plan.route.x, y: sourceY + edge.parallelOffset });
      appendPoint(points, { x: plan.route.x, y: targetY + edge.parallelOffset });
      appendPoint(points, { x: targetBendX, y: targetY + edge.parallelOffset });
      appendPoint(points, { x: targetBendX, y: targetY });
      appendPoint(points, end);
    } else if (plan.type === "same" || plan.type === "self") {
      const start = { x: edge.from.x + edge.from.width, y: sourceY };
      const end = { x: edge.to.x + edge.to.width, y: targetY };
      appendPoint(points, start);
      appendPoint(points, { x: start.x + 14, y: sourceY });
      appendPoint(points, { x: start.x + 14, y: sourceY + edge.parallelOffset });
      appendPoint(points, { x: plan.route.x, y: sourceY + edge.parallelOffset });
      appendPoint(points, { x: plan.route.x, y: targetY + edge.parallelOffset });
      appendPoint(points, { x: end.x + 14, y: targetY + edge.parallelOffset });
      appendPoint(points, { x: end.x + 14, y: targetY });
      appendPoint(points, end);
    } else {
      const direction = horizontalDirection(edge.from, edge.to);
      const start = {
        x: direction > 0 ? edge.from.x + edge.from.width : edge.from.x,
        y: sourceY,
      };
      const end = {
        x: direction > 0 ? edge.to.x : edge.to.x + edge.to.width,
        y: targetY,
      };
      const bottomY = bottomLaneByEdge.get(edge.key);
      appendPoint(points, start);
      appendPoint(points, { x: plan.source.x, y: sourceY });
      appendPoint(points, { x: plan.source.x, y: bottomY });
      appendPoint(points, { x: plan.target.x, y: bottomY });
      appendPoint(points, { x: plan.target.x, y: targetY });
      appendPoint(points, end);
    }
    edge.points = points;
  }

  const nodeRectangles = connected.map(({ x: nodeX, y: nodeY, width, height }) => ({
    x: nodeX,
    y: nodeY,
    width,
    height,
  }));
  const labelRectangles = [];
  let fallbackLabelY = Math.max(
    connectedBottom + 28,
    ...edges.flatMap(({ points }) => points.map(({ y }) => y + 18)),
  );

  function labelCandidates(edge) {
    const segments = [];
    for (let index = 1; index < edge.points.length; index += 1) {
      const first = edge.points[index - 1];
      const second = edge.points[index];
      const horizontal = first.y === second.y;
      const vertical = first.x === second.x;
      if (!horizontal && !vertical) continue;
      segments.push({
        first,
        second,
        horizontal,
        length: Math.abs(second.x - first.x) + Math.abs(second.y - first.y),
        index,
      });
    }
    segments.sort((left, right) => right.length - left.length || left.index - right.index);
    const candidates = [];
    const fractions = [0.5, 0.3, 0.7, 0.18, 0.82];
    for (const segment of segments) {
      for (const fraction of fractions) {
        const centerX = segment.first.x + (segment.second.x - segment.first.x) * fraction;
        const centerY = segment.first.y + (segment.second.y - segment.first.y) * fraction;
        if (segment.horizontal) {
          candidates.push({
            x: centerX - edge.labelWidth / 2,
            y: centerY - edge.labelHeight - 7,
          });
          candidates.push({
            x: centerX - edge.labelWidth / 2,
            y: centerY + 7,
          });
        } else {
          candidates.push({
            x: centerX + 8,
            y: centerY - edge.labelHeight / 2,
          });
          candidates.push({
            x: centerX - edge.labelWidth - 8,
            y: centerY - edge.labelHeight / 2,
          });
        }
      }
    }
    return candidates;
  }

  for (const edge of [...edges].sort(compareEdge)) {
    let rectangle = null;
    for (const candidate of labelCandidates(edge)) {
      const next = {
        x: candidate.x,
        y: candidate.y,
        width: edge.labelWidth,
        height: edge.labelHeight,
      };
      if (nodeRectangles.some((node) => rectanglesOverlap(next, node, 4))) continue;
      if (labelRectangles.some((label) => rectanglesOverlap(next, label, 6))) continue;
      rectangle = next;
      break;
    }
    if (rectangle === null) {
      rectangle = {
        x: MARGIN,
        y: fallbackLabelY,
        width: edge.labelWidth,
        height: edge.labelHeight,
      };
      fallbackLabelY += edge.labelHeight + 10;
    }
    labelRectangles.push(rectangle);
    edge.label = rectangle;
  }

  let contentBottom = Math.max(
    connectedBottom,
    ...edges.flatMap(({ points, label }) => [
      ...points.map(({ y }) => y),
      label.y + label.height,
    ]),
  );
  let isolatedLabel = null;
  if (isolated.length > 0) {
    const maximumWidth = Math.max(...isolated.map(({ width }) => width));
    const availableWidth = Math.max(
      maximumWidth,
      connectedRight + outerRightWidth - MARGIN,
    );
    const columnCount = connected.length === 0
      ? Math.min(6, Math.max(1, Math.ceil(Math.sqrt(isolated.length * 1.5))))
      : Math.min(
          6,
          Math.max(1, Math.floor((availableWidth + 44) / (maximumWidth + 44))),
        );
    const isolatedTop = connected.length === 0 ? MARGIN : contentBottom + 54;
    isolatedLabel = {
      x: MARGIN,
      y: isolatedTop,
      width: 72,
      height: 18,
    };
    let rowTop = isolatedTop + 28;
    for (let start = 0; start < isolated.length; start += columnCount) {
      const row = isolated.slice(start, start + columnCount);
      const rowHeight = Math.max(...row.map(({ height }) => height));
      row.forEach((node, columnIndex) => {
        node.x = MARGIN + columnIndex * (maximumWidth + 44);
        node.y = rowTop;
        node.layer = null;
      });
      rowTop += rowHeight + NODE_GAP;
    }
    contentBottom = rowTop - NODE_GAP;
  }

  const allRectangles = nodes.map(({ x: nodeX, y: nodeY, width, height }) => ({
    x: nodeX,
    y: nodeY,
    width,
    height,
  }));
  const xValues = [
    ...allRectangles.flatMap((rectangle) => [rectangle.x, rectangle.x + rectangle.width]),
    ...edges.flatMap(({ points, label }) => [
      ...points.map(({ x: pointX }) => pointX),
      label.x,
      label.x + label.width,
    ]),
  ];
  const yValues = [
    ...allRectangles.flatMap((rectangle) => [rectangle.y, rectangle.y + rectangle.height]),
    ...edges.flatMap(({ points, label }) => [
      ...points.map(({ y: pointY }) => pointY),
      label.y,
      label.y + label.height,
    ]),
  ];
  if (isolatedLabel) {
    xValues.push(isolatedLabel.x, isolatedLabel.x + isolatedLabel.width);
    yValues.push(isolatedLabel.y - isolatedLabel.height, isolatedLabel.y);
  }
  const minimumX = Math.min(...xValues);
  const minimumY = Math.min(...yValues);
  const shiftX = MARGIN - minimumX;
  const shiftY = MARGIN - minimumY;
  const quantize = (value) => Math.round(value * 100) / 100;

  const outputNodes = nodes
    .map((node) => ({
      id: node.id,
      x: quantize(node.x + shiftX),
      y: quantize(node.y + shiftY),
      width: quantize(node.width),
      height: quantize(node.height),
      connected: node.connected,
      layer: node.layer,
    }))
    .sort((left, right) => {
      const leftNode = nodeByKey.get(idKey(left.id, "output node"));
      const rightNode = nodeByKey.get(idKey(right.id, "output node"));
      return leftNode.sourceIndex - rightNode.sourceIndex;
    });
  const outputEdges = edges
    .map((edge) => {
      const points = edge.points.map(({ x: pointX, y: pointY }) => ({
        x: quantize(pointX + shiftX),
        y: quantize(pointY + shiftY),
      }));
      const label = {
        x: quantize(edge.label.x + shiftX),
        y: quantize(edge.label.y + shiftY),
        width: quantize(edge.label.width),
        height: quantize(edge.label.height),
      };
      return {
        id: edge.id,
        points,
        path: pathFromPoints(points),
        label,
      };
    })
    .sort((left, right) => {
      const leftEdge = edges.find((edge) => edge.key === idKey(left.id, "output edge"));
      const rightEdge = edges.find((edge) => edge.key === idKey(right.id, "output edge"));
      return leftEdge.sourceIndex - rightEdge.sourceIndex;
    });
  const shiftedIsolatedLabel = isolatedLabel === null
    ? null
    : {
        x: quantize(isolatedLabel.x + shiftX),
        y: quantize(isolatedLabel.y + shiftY),
      };
  const maximumX = Math.max(
    ...outputNodes.map(({ x: nodeX, width }) => nodeX + width),
    ...outputEdges.flatMap(({ points, label }) => [
      ...points.map(({ x: pointX }) => pointX),
      label.x + label.width,
    ]),
    shiftedIsolatedLabel === null ? 0 : shiftedIsolatedLabel.x + 72,
  );
  const maximumY = Math.max(
    ...outputNodes.map(({ y: nodeY, height }) => nodeY + height),
    ...outputEdges.flatMap(({ points, label }) => [
      ...points.map(({ y: pointY }) => pointY),
      label.y + label.height,
    ]),
    shiftedIsolatedLabel === null ? 0 : shiftedIsolatedLabel.y,
  );

  return {
    width: Math.ceil(maximumX + MARGIN),
    height: Math.ceil(maximumY + MARGIN),
    margin: MARGIN,
    nodes: outputNodes,
    edges: outputEdges,
    isolatedLabel: shiftedIsolatedLabel,
  };
}

export const layoutErGeometry = layoutErDiagram;

const STYLE = `
:root {
  color-scheme: light dark;
  --page: #f5f5f2;
  --surface: #ffffff;
  --surface-soft: #f8f8f5;
  --text: #222220;
  --muted: #676762;
  --line: #ddddda;
  --line-strong: #c7c7c2;
  --shadow: 0 12px 34px rgba(24, 24, 22, 0.08);
  --physical: #257de0;
  --logical: #8b5fbf;
  --selected: #c86f00;
  --warning: #b53b3d;
}
* { box-sizing: border-box; }
html { background: var(--page); }
body {
  margin: 0;
  min-width: 0;
  overflow-x: hidden;
  background: var(--page);
  color: var(--text);
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 15px;
  line-height: 1.55;
}
button, input, select { font: inherit; }
button, input, select, summary, .er-node { outline-offset: 3px; }
:focus-visible { outline: 2px solid currentColor; }
bdi, .isolate { unicode-bidi: isolate; }
h1, h2, h3, p, td, th, summary { overflow-wrap: anywhere; }
.page {
  width: min(1240px, calc(100% - 32px));
  margin: 28px auto 56px;
}
.shell {
  overflow: clip;
  border: 1px solid var(--line);
  border-radius: 18px;
  background: var(--surface);
  box-shadow: var(--shadow);
}
.hero {
  padding: 26px 28px 22px;
  border-bottom: 1px solid var(--line);
  background: var(--surface);
}
.eyebrow {
  margin: 0 0 5px;
  color: var(--muted);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.09em;
  text-transform: uppercase;
}
h1 {
  margin: 0;
  font-size: clamp(25px, 4vw, 38px);
  line-height: 1.16;
  letter-spacing: -0.025em;
}
.snapshot-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  margin: 18px 0 0;
  padding: 0;
  list-style: none;
}
.snapshot-meta li,
.pill {
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface-soft);
  color: var(--muted);
  padding: 4px 10px;
  font-size: 12px;
}
.overview {
  display: grid;
  grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.1fr);
  gap: 18px;
  padding: 20px 28px 24px;
  border-bottom: 1px solid var(--line);
}
.card {
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: 13px;
  background: var(--surface-soft);
  padding: 16px 17px;
}
.card h2,
.section-heading h2 {
  margin: 0;
  font-size: 16px;
  line-height: 1.3;
}
.totals {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 9px 14px;
  margin: 14px 0 0;
  padding: 0;
  list-style: none;
}
.totals li {
  border-bottom: 1px solid var(--line);
  padding-bottom: 7px;
}
.totals span { display: block; color: var(--muted); font-size: 12px; }
.totals strong { display: block; margin-top: 2px; font-size: 18px; }
.legend {
  display: grid;
  gap: 9px;
  margin: 13px 0 0;
  padding: 0;
  list-style: none;
}
.legend li { display: flex; align-items: center; gap: 9px; }
.legend-line {
  width: 34px;
  height: 0;
  border-top: 3px solid var(--physical);
}
.legend-line.logical { border-top: 3px dashed var(--logical); }
.legend-note { color: var(--muted); font-size: 13px; }
.filters {
  display: none;
  position: sticky;
  top: 0;
  z-index: 5;
  grid-template-columns: minmax(190px, 1fr) minmax(150px, 0.42fr) minmax(220px, 0.65fr) auto;
  gap: 12px;
  align-items: end;
  padding: 15px 28px;
  border-bottom: 1px solid var(--line);
  background: var(--surface);
}
.js .filters { display: grid; }
.js .filter-summary { display: flex; }
.control { min-width: 0; }
.control > label {
  display: block;
  margin: 0 0 5px;
  color: var(--muted);
  font-size: 12px;
  font-weight: 700;
}
.control input[type="search"],
.control select {
  width: 100%;
  min-width: 0;
  height: 38px;
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text);
  padding: 7px 10px;
}
.neighbor-toggle {
  display: inline-flex;
  min-height: 38px;
  align-items: center;
  gap: 7px;
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  padding: 7px 10px;
  font-size: 13px;
}
.neighbor-toggle:has(input:disabled) { color: var(--muted); }
.actions { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; }
button {
  min-height: 36px;
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text);
  padding: 6px 10px;
  cursor: pointer;
}
button:hover { background: var(--surface-soft); }
.filter-summary {
  display: none;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 28px;
  border-bottom: 1px solid var(--line);
  color: var(--muted);
  font-size: 13px;
}
#selection-status { unicode-bidi: isolate; }
.content-section { padding: 22px 28px 28px; }
.content-section + .content-section { border-top: 1px solid var(--line); }
.section-heading {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 13px;
}
.section-heading p { margin: 0; color: var(--muted); font-size: 13px; text-align: right; }
.detail-heading-tools { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.detail-actions { display: none; flex-wrap: wrap; gap: 6px; }
.js .detail-actions { display: flex; }
.diagram-scroll {
  max-width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
  border: 1px solid var(--line);
  border-radius: 13px;
  background: var(--surface-soft);
  overscroll-behavior-inline: contain;
}
.er-diagram { display: block; max-width: none; background: var(--surface-soft); }
.er-edge-path {
  fill: none;
  stroke: var(--physical);
  stroke-width: 2.2;
  vector-effect: non-scaling-stroke;
}
.relation-physical .er-edge-path { marker-end: url("#arrow-physical"); }
.relation-logical .er-edge-path {
  marker-end: url("#arrow-logical");
  stroke: var(--logical);
  stroke-dasharray: 8 6;
}
.marker-physical,
.marker-logical { fill: context-stroke; }
.er-edge-label {
  fill: var(--text);
  stroke: var(--surface-soft);
  stroke-width: 5px;
  paint-order: stroke fill;
  font-size: 11px;
  pointer-events: none;
  text-anchor: middle;
}
.er-edge.relation-active .er-edge-path { stroke: var(--selected); stroke-width: 3.4; }
.er-edge:not(.relation-active).selection-muted { opacity: 0.24; }
.er-node { cursor: pointer; color: var(--text); }
.er-node rect {
  fill: var(--surface);
  stroke: var(--line-strong);
  stroke-width: 1.5;
  vector-effect: non-scaling-stroke;
}
.er-node:hover rect,
.er-node:focus rect { stroke: var(--physical); stroke-width: 2.4; }
.er-node.selected rect { stroke: var(--selected); stroke-width: 3.2; }
.er-node.related rect { stroke: var(--physical); stroke-width: 2.2; }
.er-node-title { fill: var(--text); font-size: 14px; font-weight: 750; }
.er-node-kind { fill: var(--muted); font-size: 10px; }
.er-node-column { fill: var(--muted); font-size: 11px; }
.er-section-label { fill: var(--muted); font-size: 12px; font-weight: 700; letter-spacing: 0.04em; }
.graph-empty,
.empty-results,
.empty-note {
  margin: 15px 0 0;
  border: 1px dashed var(--line-strong);
  border-radius: 10px;
  background: var(--surface-soft);
  padding: 18px;
  text-align: center;
}
.graph-empty { margin: 12px 0 0; }
.empty-results p { margin: 0 0 10px; }
.table-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 9px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.table-list > li { min-width: 0; }
.table-item {
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: 11px;
  background: var(--surface);
}
.table-item > summary {
  display: grid;
  position: relative;
  grid-template-columns: minmax(0, 1fr) minmax(250px, 0.58fr);
  gap: 12px;
  align-items: center;
  min-width: 0;
  border-radius: 10px;
  padding: 10px 12px 10px 34px;
  cursor: pointer;
}
.table-item > summary:hover { background: var(--surface-soft); }
.detail-marker {
  position: absolute;
  inset-block-start: 15px;
  inset-inline-start: 12px;
  width: 12px;
  color: var(--muted);
  font-size: 12px;
  line-height: 1;
  text-align: center;
}
.detail-marker::before { content: "▸"; }
.table-item[open] > summary .detail-marker::before { content: "▾"; }
.table-primary { display: flex; min-width: 0; align-items: baseline; gap: 8px; }
.table-title { min-width: 0; font-weight: 750; overflow-wrap: anywhere; }
.table-meta { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
.table-item.selected { border-color: var(--selected); box-shadow: inset 0 0 0 1px var(--selected); }
.table-item.related { border-color: var(--physical); }
.table-body { border-top: 1px solid var(--line); padding: 12px; }
.column-wrap { max-width: 100%; overflow-x: auto; }
.columns {
  width: 100%;
  min-width: 720px;
  border-collapse: collapse;
  font-size: 13px;
}
.columns th,
.columns td {
  border-bottom: 1px solid var(--line);
  padding: 7px 8px;
  text-align: left;
  vertical-align: top;
}
.columns th { color: var(--muted); font-size: 11px; white-space: nowrap; }
.columns tr:last-child td { border-bottom: 0; }
.column-name { font-weight: 700; }
.generated { color: var(--muted); font-size: 11px; }
.relation-heading { margin: 14px 0 7px; font-size: 13px; }
.relation-list {
  display: grid;
  gap: 5px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.relation-item {
  min-width: 0;
  border-inline-start: 3px solid var(--physical);
  border-radius: 0 7px 7px 0;
  background: var(--surface-soft);
  padding: 7px 9px;
  font-size: 13px;
  overflow-wrap: anywhere;
  white-space: normal;
}
.relation-item.relation-logical { border-inline-start-style: dashed; border-inline-start-color: var(--logical); }
.relation-item.relation-active { border-inline-start-color: var(--selected); }
.relation-kind { font-weight: 750; }
.warning { color: var(--warning); font-weight: 700; }
.views {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.views li {
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface-soft);
  padding: 5px 9px;
}
.muted { color: var(--muted); }
[hidden] { display: none !important; }
@media (prefers-color-scheme: dark) {
  :root {
    --page: #111111;
    --surface: #191919;
    --surface-soft: #202020;
    --text: #eeeeeb;
    --muted: #aaa9a3;
    --line: #353533;
    --line-strong: #4a4a47;
    --shadow: 0 14px 40px rgba(0, 0, 0, 0.3);
    --physical: #338ced;
    --logical: #b58ae3;
    --selected: #f0a33a;
    --warning: #eb6263;
  }
}
@media (max-width: 900px) {
  .overview { grid-template-columns: 1fr; }
  .filters { grid-template-columns: 1fr 1fr; }
  .actions { justify-content: flex-start; }
  .table-item > summary { grid-template-columns: minmax(0, 1fr); gap: 5px; }
  .table-meta { justify-content: flex-start; }
}
@media (max-width: 560px) {
  .page { width: 100%; margin: 0; }
  .shell { border-inline: 0; border-radius: 0; }
  .hero, .overview, .content-section { padding-inline: 16px; }
  .filters { position: static; grid-template-columns: 1fr; padding-inline: 16px; }
  .filter-summary { align-items: flex-start; flex-direction: column; padding-inline: 16px; }
  .totals { grid-template-columns: 1fr 1fr; }
  .section-heading { align-items: flex-start; flex-direction: column; }
  .section-heading p { text-align: left; }
  .table-primary { flex-wrap: wrap; }
}
@media print {
  :root {
    --page: #ffffff;
    --surface: #ffffff;
    --surface-soft: #ffffff;
    --text: #000000;
    --muted: #444444;
    --line: #cfcfcf;
    --line-strong: #999999;
    --shadow: none;
  }
  body { overflow: visible; background: #ffffff; font-size: 10pt; }
  .page { width: 100%; margin: 0; }
  .shell { overflow: visible; border: 0; border-radius: 0; box-shadow: none; }
  .filters, .filter-summary, .empty-results, .graph-empty { display: none !important; }
  .hero, .overview, .content-section { padding-inline: 0; }
  .diagram-scroll, .column-wrap { overflow: visible; border: 0; }
  .er-diagram { width: 100%; height: auto; }
  .columns { min-width: 0; font-size: 8.5pt; }
  details::details-content {
    display: block !important;
    content-visibility: visible !important;
  }
  details:not([open]) > :not(summary) { display: block !important; }
  .table-item, .relation-item, tr { break-inside: avoid; }
}
`;

const SCRIPT = `
${layoutErDiagram.toString()}
(() => {
  "use strict";
  document.documentElement.classList.add("js");
  const search = document.getElementById("er-search");
  const relationType = document.getElementById("relation-type");
  const neighborhood = document.getElementById("selected-neighborhood");
  const count = document.getElementById("filter-count");
  const selectionStatus = document.getElementById("selection-status");
  const empty = document.getElementById("empty-results");
  const graphEmpty = document.getElementById("graph-empty");
  const diagram = document.querySelector("svg.er-diagram");
  const isolatedLabel = document.querySelector("[data-isolated-label]");
  const clearButtons = Array.from(document.querySelectorAll("[data-clear-filters]"));
  const expandButtons = Array.from(document.querySelectorAll("[data-expand-details]"));
  const collapseButtons = Array.from(document.querySelectorAll("[data-collapse-details]"));
  const tableDetails = Array.from(document.querySelectorAll("details.table-item"));
  const graphNodes = Array.from(document.querySelectorAll(".er-node[data-table-index]"));
  const edges = Array.from(document.querySelectorAll(".er-edge[data-relation-id]"));
  const relationRows = Array.from(document.querySelectorAll(".relation-item[data-relation-id]"));
  if (!search || !relationType || !neighborhood || !count || !empty || !graphEmpty || !diagram) return;

  const detailByIndex = new Map(tableDetails.map((detail) => [Number(detail.dataset.tableIndex), detail]));
  const nodeByIndex = new Map(graphNodes.map((node) => [Number(node.dataset.tableIndex), node]));
  const records = tableDetails.map((detail) => ({
    index: Number(detail.dataset.tableIndex),
    detail,
    node: nodeByIndex.get(Number(detail.dataset.tableIndex)) || null,
    search: (detail.dataset.search || "").toLowerCase(),
  }));
  const edgeRecords = edges.map((edge, order) => ({
    edge,
    order,
    id: edge.dataset.relationId || "",
    kind: edge.dataset.kind || "",
    from: Number(edge.dataset.fromIndex),
    to: Number(edge.dataset.toIndex),
    fromY: Number(edge.dataset.fromY),
    toY: Number(edge.dataset.toY),
    labelWidth: Number(edge.dataset.labelWidth),
    labelHeight: Number(edge.dataset.labelHeight),
    path: edge.querySelector(".er-edge-path"),
    label: edge.querySelector(".er-edge-label"),
  }));
  const rowsById = new Map();
  for (const row of relationRows) {
    const id = row.dataset.relationId || "";
    const rows = rowsById.get(id) || [];
    rows.push(row);
    rowsById.set(id, rows);
  }

  let selected = null;
  let filtersActive = false;
  let filterOpenState = null;
  let printState = null;

  function setHidden(element, hidden) {
    element.hidden = hidden;
    if (hidden) element.setAttribute?.("hidden", "");
    else element.removeAttribute?.("hidden");
  }

  function isHidden(element) {
    return element.hasAttribute?.("hidden") ?? Boolean(element.hidden);
  }

  function captureOpenState() {
    return new Map(tableDetails.map((detail) => [detail, detail.open]));
  }

  function restoreOpenState(state) {
    if (!state) return;
    for (const [detail, open] of state) detail.open = open;
  }

  function relationAllowed(kind) {
    return relationType.value === "all" || relationType.value === kind;
  }

  function relayoutGraph(visible, visibleRelationIds) {
    if (visible.size === 0) {
      diagram.setAttribute("width", "320");
      diagram.setAttribute("height", "140");
      diagram.setAttribute("viewBox", "0 0 320 140");
      if (isolatedLabel) setHidden(isolatedLabel, true);
      return;
    }
    const geometry = layoutErDiagram({
      nodes: records
        .filter((record) => visible.has(record.index) && record.node)
        .map((record) => ({
          id: record.index,
          order: record.index,
          width: Number(record.node.dataset.nodeWidth),
          height: Number(record.node.dataset.nodeHeight),
        })),
      edges: edgeRecords
        .filter((relation) => visibleRelationIds.has(relation.id))
        .map((relation) => ({
          id: relation.id,
          order: relation.order,
          from: relation.from,
          to: relation.to < 0 ? null : relation.to,
          fromY: relation.fromY,
          toY: relation.to < 0 ? null : relation.toY,
          labelWidth: relation.labelWidth,
          labelHeight: relation.labelHeight,
        })),
    });
    const geometryNodeByIndex = new Map(geometry.nodes.map((node) => [Number(node.id), node]));
    for (const record of records) {
      if (!record.node || !visible.has(record.index)) continue;
      const node = geometryNodeByIndex.get(record.index);
      if (node) {
        const rectangle = record.node.querySelector(":scope > rect");
        const content = record.node.querySelector(":scope > .er-node-content");
        rectangle?.setAttribute("x", String(node.x));
        rectangle?.setAttribute("y", String(node.y));
        content?.setAttribute("transform", "translate(" + node.x + " " + node.y + ")");
      }
    }
    const geometryEdgeById = new Map(geometry.edges.map((edge) => [String(edge.id), edge]));
    for (const relation of edgeRecords) {
      if (!visibleRelationIds.has(relation.id)) continue;
      const edge = geometryEdgeById.get(relation.id);
      if (!edge) continue;
      relation.path?.setAttribute("d", edge.path);
      relation.label?.setAttribute("x", String(edge.label.x + edge.label.width / 2));
      relation.label?.setAttribute("y", String(edge.label.y + edge.label.height - 4));
    }
    diagram.setAttribute("width", String(geometry.width));
    diagram.setAttribute("height", String(geometry.height));
    diagram.setAttribute("viewBox", "0 0 " + geometry.width + " " + geometry.height);
    if (isolatedLabel) {
      const label = geometry.isolatedLabel;
      setHidden(isolatedLabel, label === null);
      if (label) {
        isolatedLabel.setAttribute("x", String(label.x));
        isolatedLabel.setAttribute("y", String(label.y));
      }
    }
  }

  function relayoutVisibleDom() {
    const visible = new Set(records.filter((record) => !isHidden(record.detail)).map((record) => record.index));
    const visibleRelationIds = new Set(edgeRecords.filter((relation) => !isHidden(relation.edge)).map((relation) => relation.id));
    relayoutGraph(visible, visibleRelationIds);
  }

  function selectTable(index) {
    selected = selected === index ? null : index;
    if (selected === null) neighborhood.checked = false;
    applyFilters();
  }

  function applyFilters() {
    const query = search.value.trim().toLowerCase();
    const direct = new Set(
      records.filter((record) => query === "" || record.search.includes(query)).map((record) => record.index),
    );
    if (selected !== null && !direct.has(selected)) {
      selected = null;
      neighborhood.checked = false;
    }
    neighborhood.disabled = selected === null;

    let visible = new Set(direct);
    if (selected !== null && neighborhood.checked) {
      const neighbors = new Set([selected]);
      for (const relation of edgeRecords) {
        if (!relationAllowed(relation.kind)) continue;
        if (relation.from === selected && relation.to >= 0) neighbors.add(relation.to);
        if (relation.to === selected) neighbors.add(relation.from);
      }
      visible = new Set([...visible].filter((index) => neighbors.has(index)));
    }

    const active = query !== "" || relationType.value !== "all" || neighborhood.checked;
    if (active && !filtersActive) filterOpenState = captureOpenState();
    if (!active && filtersActive) {
      restoreOpenState(filterOpenState);
      filterOpenState = null;
    } else if (active) {
      restoreOpenState(filterOpenState);
      if (query !== "") {
        for (const record of records) {
          if (direct.has(record.index)) record.detail.open = true;
        }
      }
    }
    filtersActive = active;
    if (selected !== null) detailByIndex.get(selected).open = true;

    for (const record of records) {
      const shown = visible.has(record.index);
      setHidden(record.detail, !shown);
      if (record.node) setHidden(record.node, !shown);
      const isSelected = selected === record.index;
      record.detail.classList.toggle("selected", isSelected);
      if (record.node) record.node.classList.toggle("selected", isSelected);
      record.detail.classList.remove("related");
      if (record.node) record.node.classList.remove("related");
      if (record.node) record.node.setAttribute("aria-pressed", isSelected ? "true" : "false");
    }

    let visibleRelations = 0;
    const visibleRelationIds = new Set();
    const relatedTables = new Set();
    for (const relation of edgeRecords) {
      const shown =
        relationAllowed(relation.kind) &&
        visible.has(relation.from) &&
        (relation.to < 0 || visible.has(relation.to));
      setHidden(relation.edge, !shown);
      const activeRelation = shown && selected !== null && (relation.from === selected || relation.to === selected);
      relation.edge.classList.toggle("relation-active", activeRelation);
      relation.edge.classList.toggle("selection-muted", shown && selected !== null && !activeRelation);
      for (const row of rowsById.get(relation.id) || []) {
        setHidden(row, !shown);
        row.classList.toggle("relation-active", activeRelation);
      }
      if (shown) {
        visibleRelations += 1;
        visibleRelationIds.add(relation.id);
      }
      if (activeRelation) {
        relatedTables.add(relation.from);
        if (relation.to >= 0) relatedTables.add(relation.to);
      }
    }
    if (selected !== null) relatedTables.delete(selected);
    for (const index of relatedTables) {
      detailByIndex.get(index)?.classList.add("related");
      nodeByIndex.get(index)?.classList.add("related");
    }

    relayoutGraph(visible, visibleRelationIds);
    const hiddenRelations = edgeRecords.length - visibleRelations;
    count.textContent = "显示 " + visible.size + " / " + records.length + " 张表 · 隐藏 " + hiddenRelations + " 条关系";
    setHidden(empty, visible.size !== 0);
    setHidden(graphEmpty, visible.size !== 0);
    if (selectionStatus) {
      selectionStatus.textContent = selected === null
        ? "未选中表"
        : "已选中 " + (detailByIndex.get(selected)?.dataset.tableName || "1 张表");
    }
  }

  function clearFilters() {
    search.value = "";
    relationType.value = "all";
    neighborhood.checked = false;
    selected = null;
    applyFilters();
    search.focus();
  }

  search.addEventListener("input", applyFilters);
  relationType.addEventListener("change", applyFilters);
  neighborhood.addEventListener("change", applyFilters);
  for (const button of clearButtons) button.addEventListener("click", clearFilters);
  for (const button of expandButtons) {
    button.addEventListener("click", () => {
      for (const detail of tableDetails) {
        if (!isHidden(detail)) detail.open = true;
      }
    });
  }
  for (const button of collapseButtons) {
    button.addEventListener("click", () => {
      for (const detail of tableDetails) detail.open = selected === Number(detail.dataset.tableIndex);
    });
  }
  for (const detail of tableDetails) {
    const summary = detail.querySelector(":scope > summary");
    if (summary) {
      summary.addEventListener("click", () => {
        const index = Number(detail.dataset.tableIndex);
        selectTable(index);
        queueMicrotask(() => {
          if (selected === index) detail.open = true;
        });
      });
    }
  }
  for (const node of graphNodes) {
    const index = Number(node.dataset.tableIndex);
    node.addEventListener("click", () => selectTable(index));
    node.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        selectTable(index);
      }
    });
  }
  window.addEventListener("beforeprint", () => {
    if (printState) return;
    const visibility = new Map();
    const printable = [...tableDetails, ...graphNodes, ...edges, ...relationRows];
    if (isolatedLabel) printable.push(isolatedLabel);
    for (const element of printable) {
      visibility.set(element, isHidden(element));
      setHidden(element, false);
    }
    printState = { open: captureOpenState(), visibility };
    for (const detail of tableDetails) detail.open = true;
    relayoutGraph(
      new Set(records.map((record) => record.index)),
      new Set(edgeRecords.map((relation) => relation.id)),
    );
  });
  window.addEventListener("afterprint", () => {
    if (!printState) return;
    restoreOpenState(printState.open);
    for (const [element, hidden] of printState.visibility) setHidden(element, hidden);
    printState = null;
    relayoutVisibleDom();
  });
  applyFilters();
})();
`;

const STYLE_HASH = createHash("sha256").update(STYLE, "utf8").digest("base64");
const SCRIPT_HASH = createHash("sha256").update(SCRIPT, "utf8").digest("base64");

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function dataObject(value, expectedKeys, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be an object`);
  }
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key) => typeof key !== "string" || !expectedKeys.includes(key))
  ) {
    throw invalid(invalidKeysMessage(name, keys, expectedKeys));
  }
  const result = {};
  for (const key of expectedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw invalid(`${name} has invalid properties`);
    }
    result[key] = descriptor.value;
  }
  return result;
}

function dataArray(value, name, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Array.isArray(value)) throw invalid(`${name} must be an array`);
  if (!Number.isSafeInteger(value.length) || value.length > maximum) {
    throw invalid(`${name} is too large`);
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1) {
    throw invalid(`${name} must be a dense array`);
  }
  const result = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw invalid(`${name} must be a dense data array`);
    }
    result.push(descriptor.value);
  }
  if (
    keys.some(
      (key) =>
        typeof key === "symbol" ||
        (key !== "length" &&
          (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)),
    )
  ) {
    throw invalid(`${name} has invalid properties`);
  }
  return result;
}

function textValue(value, name, { empty = true } = {}) {
  if (typeof value !== "string" || (!empty && value.length === 0)) {
    throw invalid(`${name} must be a string`);
  }
  return value;
}

function safeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function booleanValue(value, name) {
  if (typeof value !== "boolean") throw invalid(`${name} must be a boolean`);
  return value;
}

function asciiKey(value) {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    result += code >= 0x41 && code <= 0x5a
      ? String.fromCharCode(code + 0x20)
      : value[index];
  }
  return result;
}

function compareUtf8(left, right) {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function compareLists(left, right) {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const order = compareUtf8(left[index], right[index]);
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

function identifierArray(value, name, maximum = MAX_COLUMNS) {
  const values = dataArray(value, name, maximum).map((entry, index) =>
    textValue(entry, `${name}[${index}]`),
  );
  if (values.length === 0) throw invalid(`${name} must not be empty`);
  return values;
}

function nameMap(values, name) {
  const result = new Map();
  for (const value of values) {
    const key = asciiKey(value.name ?? value);
    if (result.has(key)) throw invalid(`${name} names must be unique`);
    result.set(key, value);
  }
  return result;
}

function sameColumnSet(left, right) {
  if (left.length !== right.length) return false;
  const leftKeys = new Set(left.map(asciiKey));
  const rightKeys = new Set(right.map(asciiKey));
  if (leftKeys.size !== left.length || rightKeys.size !== right.length) return false;
  return [...leftKeys].every((key) => rightKeys.has(key));
}

function validateSnapshot(value) {
  const snapshot = dataObject(value, SNAPSHOT_KEYS, "snapshot");
  if (snapshot.contract !== "pm.er-snapshot" || snapshot.version !== 1) {
    throw invalid("snapshot contract is not supported");
  }
  const name = textValue(snapshot.name, "snapshot.name", { empty: false });
  const excluded = safeInteger(snapshot.excluded, "snapshot.excluded");
  const views = dataArray(snapshot.views, "snapshot.views").map(
    (entry, index) => textValue(entry, `snapshot.views[${index}]`),
  );
  nameMap(views, "snapshot view");

  let totalColumns = 0;
  const tables = dataArray(snapshot.tables, "snapshot.tables", MAX_TABLES).map(
    (value, tableIndex) => {
      const raw = dataObject(
        value,
        TABLE_KEYS,
        `snapshot.tables[${tableIndex}]`,
      );
      const tableName = textValue(
        raw.name,
        `snapshot.tables[${tableIndex}].name`,
      );
      if (!["table", "virtual"].includes(raw.kind)) {
        throw invalid(`snapshot.tables[${tableIndex}].kind is invalid`);
      }
      let columns = null;
      let columnByName = null;
      let primaryKey = [];
      if (raw.columns !== null) {
        columns = dataArray(
          raw.columns,
          `snapshot.tables[${tableIndex}].columns`,
          MAX_COLUMNS,
        ).map((value, columnIndex) => {
          const column = dataObject(
            value,
            COLUMN_KEYS,
            `snapshot.tables[${tableIndex}].columns[${columnIndex}]`,
          );
          const primaryKeyPosition =
            column.primaryKey === null
              ? null
              : (() => {
                  if (
                    !Number.isSafeInteger(column.primaryKey) ||
                    column.primaryKey < 1
                  ) {
                    throw invalid(
                      `snapshot.tables[${tableIndex}].columns[${columnIndex}].primaryKey is invalid`,
                    );
                  }
                  return column.primaryKey;
                })();
          return {
            name: textValue(
              column.name,
              `snapshot.tables[${tableIndex}].columns[${columnIndex}].name`,
            ),
            type: textValue(
              column.type,
              `snapshot.tables[${tableIndex}].columns[${columnIndex}].type`,
            ),
            nullable: booleanValue(
              column.nullable,
              `snapshot.tables[${tableIndex}].columns[${columnIndex}].nullable`,
            ),
            primaryKey: primaryKeyPosition,
            generated: booleanValue(
              column.generated,
              `snapshot.tables[${tableIndex}].columns[${columnIndex}].generated`,
            ),
          };
        });
        totalColumns += columns.length;
        if (!Number.isSafeInteger(totalColumns) || totalColumns > MAX_COLUMNS) {
          throw invalid("snapshot exceeds 10000 columns");
        }
        columnByName = nameMap(
          columns,
          `snapshot.tables[${tableIndex}] column`,
        );
        const primaryColumns = columns
          .filter(({ primaryKey: position }) => position !== null)
          .sort((left, right) => left.primaryKey - right.primaryKey);
        if (
          primaryColumns.some(
            (column, index) => column.primaryKey !== index + 1,
          )
        ) {
          throw invalid(`snapshot.tables[${tableIndex}] primary key is invalid`);
        }
        primaryKey = primaryColumns.map(({ name }) => name);
      } else if (raw.kind !== "virtual") {
        throw invalid(`snapshot.tables[${tableIndex}].columns is invalid`);
      }

      const uniques = dataArray(
        raw.uniques,
        `snapshot.tables[${tableIndex}].uniques`,
      ).map((value, uniqueIndex) => {
        const unique = identifierArray(
          value,
          `snapshot.tables[${tableIndex}].uniques[${uniqueIndex}]`,
        );
        if (columns === null) {
          throw invalid(`snapshot.tables[${tableIndex}].uniques is invalid`);
        }
        const seen = new Set();
        const canonical = unique.map((column) => {
          const key = asciiKey(column);
          const actual = columnByName.get(key);
          if (!actual || seen.has(key)) {
            throw invalid(`snapshot.tables[${tableIndex}].uniques is invalid`);
          }
          seen.add(key);
          return actual.name;
        });
        return canonical;
      });
      const sortedUniques = [...uniques].sort(compareLists);
      for (let index = 1; index < sortedUniques.length; index += 1) {
        if (compareLists(sortedUniques[index - 1], sortedUniques[index]) === 0) {
          throw invalid(`snapshot.tables[${tableIndex}].uniques has duplicates`);
        }
      }
      return {
        name: tableName,
        kind: raw.kind,
        columns,
        uniques,
        columnByName,
        primaryKey,
      };
    },
  );
  tables.sort((left, right) => compareUtf8(left.name, right.name));
  const tableByName = nameMap(tables, "snapshot table");
  for (const view of views) {
    if (tableByName.has(asciiKey(view))) {
      throw invalid("snapshot table and view names must not overlap");
    }
  }

  const foreignKeys = dataArray(
    snapshot.foreignKeys,
    "snapshot.foreignKeys",
  ).map((value, index) => {
    const raw = dataObject(
      value,
      FOREIGN_KEY_KEYS,
      `snapshot.foreignKeys[${index}]`,
    );
    const from = textValue(raw.from, `snapshot.foreignKeys[${index}].from`);
    const to = textValue(raw.to, `snapshot.foreignKeys[${index}].to`);
    const sourceTable = tableByName.get(asciiKey(from));
    if (!sourceTable) {
      throw invalid(`snapshot.foreignKeys[${index}].from is unknown`);
    }
    const columns = identifierArray(
      raw.columns,
      `snapshot.foreignKeys[${index}].columns`,
    );
    if (
      sourceTable.columns !== null &&
      columns.some((column) => !sourceTable.columnByName.has(asciiKey(column)))
    ) {
      throw invalid(`snapshot.foreignKeys[${index}].columns are invalid`);
    }
    const canonicalColumns =
      sourceTable.columns === null
        ? columns
        : columns.map(
            (column) => sourceTable.columnByName.get(asciiKey(column)).name,
          );
    let toColumns = null;
    if (raw.toColumns !== null) {
      toColumns = identifierArray(
        raw.toColumns,
        `snapshot.foreignKeys[${index}].toColumns`,
      );
      if (toColumns.length !== canonicalColumns.length) {
        throw invalid(`snapshot.foreignKeys[${index}] column counts do not match`);
      }
    }
    const targetTable = tableByName.get(asciiKey(to)) ?? null;
    const resolved = booleanValue(
      raw.resolved,
      `snapshot.foreignKeys[${index}].resolved`,
    );
    const expectedResolved =
      sourceTable.columns !== null &&
      targetTable !== null &&
      targetTable.columns !== null &&
      toColumns !== null &&
      toColumns.every((column) =>
        targetTable.columnByName.has(asciiKey(column)),
      );
    if (resolved !== expectedResolved) {
      throw invalid(`snapshot.foreignKeys[${index}].resolved is inconsistent`);
    }
    if (
      targetTable !== null &&
      targetTable.columns !== null &&
      toColumns !== null
    ) {
      toColumns = toColumns.map(
        (column) => targetTable.columnByName.get(asciiKey(column))?.name ?? column,
      );
    }
    const nullable = booleanValue(
      raw.nullable,
      `snapshot.foreignKeys[${index}].nullable`,
    );
    if (sourceTable.columns !== null) {
      const expectedNullable = canonicalColumns.some(
        (column) => sourceTable.columnByName.get(asciiKey(column)).nullable,
      );
      if (nullable !== expectedNullable) {
        throw invalid(`snapshot.foreignKeys[${index}].nullable is inconsistent`);
      }
    }
    const childUnique = booleanValue(
      raw.childUnique,
      `snapshot.foreignKeys[${index}].childUnique`,
    );
    if (sourceTable.columns !== null) {
      const expectedUnique =
        sameColumnSet(canonicalColumns, sourceTable.primaryKey) ||
        sourceTable.uniques.some((unique) =>
          sameColumnSet(canonicalColumns, unique),
        );
      if (childUnique !== expectedUnique) {
        throw invalid(`snapshot.foreignKeys[${index}].childUnique is inconsistent`);
      }
    }
    return {
      id: `physical-${index}`,
      kind: "physical",
      from: sourceTable.name,
      columns: canonicalColumns,
      to: targetTable?.name ?? to,
      toColumns,
      resolved,
      nullable,
      childUnique,
      onUpdate: textValue(
        raw.onUpdate,
        `snapshot.foreignKeys[${index}].onUpdate`,
        { empty: false },
      ),
      onDelete: textValue(
        raw.onDelete,
        `snapshot.foreignKeys[${index}].onDelete`,
        { empty: false },
      ),
    };
  });

  const logicalRelations = dataArray(
    snapshot.logicalRelations,
    "snapshot.logicalRelations",
    MAX_LOGICAL_RELATIONS,
  ).map((value, index) => {
    const raw = dataObject(
      value,
      LOGICAL_RELATION_KEYS,
      `snapshot.logicalRelations[${index}]`,
    );
    const fromTable = tableByName.get(
      asciiKey(textValue(raw.from, `snapshot.logicalRelations[${index}].from`)),
    );
    const toTable = tableByName.get(
      asciiKey(textValue(raw.to, `snapshot.logicalRelations[${index}].to`)),
    );
    if (!fromTable || !toTable || fromTable.columns === null || toTable.columns === null) {
      throw invalid(`snapshot.logicalRelations[${index}] references an unknown table`);
    }
    const columns = identifierArray(
      raw.columns,
      `snapshot.logicalRelations[${index}].columns`,
    );
    const toColumns = identifierArray(
      raw.toColumns,
      `snapshot.logicalRelations[${index}].toColumns`,
    );
    if (columns.length !== toColumns.length) {
      throw invalid(`snapshot.logicalRelations[${index}] column counts do not match`);
    }
    const canonicalColumns = columns.map((column) => {
      const actual = fromTable.columnByName.get(asciiKey(column));
      if (!actual) throw invalid(`snapshot.logicalRelations[${index}].columns are invalid`);
      return actual.name;
    });
    const canonicalToColumns = toColumns.map((column) => {
      const actual = toTable.columnByName.get(asciiKey(column));
      if (!actual) throw invalid(`snapshot.logicalRelations[${index}].toColumns are invalid`);
      return actual.name;
    });
    const label = textValue(
      raw.label,
      `snapshot.logicalRelations[${index}].label`,
    );
    if ([...label].length > 200) {
      throw invalid(`snapshot.logicalRelations[${index}].label is too long`);
    }
    return {
      id: `logical-${index}`,
      kind: "logical",
      from: fromTable.name,
      columns: canonicalColumns,
      to: toTable.name,
      toColumns: canonicalToColumns,
      label,
    };
  });

  return {
    name,
    excluded,
    views: [...views].sort(compareUtf8),
    tables,
    tableByName,
    foreignKeys,
    logicalRelations,
  };
}

function formatGeneratedAt(value) {
  const source = textValue(value, "generatedAt", { empty: false });
  const iso = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/.exec(
    source,
  );
  const display = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) UTC$/.exec(
    source,
  );
  const parts = iso ?? display;
  if (!parts) throw invalid("generatedAt must be a UTC timestamp");
  const [, year, month, day, hour, minute] = parts;
  const second = iso ? iso[6] : "00";
  const fraction = iso?.[7] ? `.${iso[7]}` : "";
  const date = new Date(
    `${year}-${month}-${day}T${hour}:${minute}:${second}${fraction}Z`,
  );
  if (
    !Number.isFinite(date.getTime()) ||
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() + 1 !== Number(month) ||
    date.getUTCDate() !== Number(day) ||
    date.getUTCHours() !== Number(hour) ||
    date.getUTCMinutes() !== Number(minute) ||
    date.getUTCSeconds() !== Number(second)
  ) {
    throw invalid("generatedAt must be a valid UTC timestamp");
  }
  return `${year}-${month}-${day} ${hour}:${minute} UTC`;
}

function validateOptions(value) {
  const options = dataObject(value, ["generatedAt"], "render options");
  return { generatedAt: formatGeneratedAt(options.generatedAt) };
}

function cleanText(value) {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value[index] + value[index + 1];
        index += 1;
      } else {
        result += "\ufffd";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      result += "\ufffd";
    } else if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      result += "\ufffd";
    } else {
      result += value[index];
    }
  }
  return result;
}

function escapeText(value) {
  return cleanText(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeAttribute(value) {
  return escapeText(value).replaceAll('"', "&quot;");
}

function bdi(value) {
  return `<bdi>${escapeText(value)}</bdi>`;
}

function svgText(value) {
  return `<tspan class="isolate">${escapeText(value)}</tspan>`;
}

function listText(values) {
  return values.map(bdi).join(", ");
}

function displayUnits(value) {
  let units = 0;
  for (const character of value) {
    units += character.codePointAt(0) <= 0xff ? 1 : 2;
  }
  return units;
}

function tableDiagramLines(table, relations) {
  if (table.columns === null) return [{ text: "列未知", column: null }];
  const flags = new Map();
  for (const column of table.columns) {
    if (column.primaryKey !== null) {
      flags.set(asciiKey(column.name), {
        name: column.name,
        primary: true,
        relation: false,
      });
    }
  }
  for (const relation of relations) {
    if (asciiKey(relation.from) === asciiKey(table.name)) {
      for (const column of relation.columns) {
        const key = asciiKey(column);
        const current = flags.get(key) ?? {
          name: column,
          primary: false,
          relation: false,
        };
        current.relation = true;
        flags.set(key, current);
      }
    }
    if (
      asciiKey(relation.to) === asciiKey(table.name) &&
      relation.toColumns !== null
    ) {
      for (const column of relation.toColumns) {
        const key = asciiKey(column);
        const current = flags.get(key) ?? {
          name: column,
          primary: false,
          relation: false,
        };
        current.relation = true;
        flags.set(key, current);
      }
    }
  }
  const ordered = table.columns
    .map(({ name }) => flags.get(asciiKey(name)))
    .filter(Boolean)
    .map((entry) => {
      const prefix = entry.primary && entry.relation
        ? "PK · 关系"
        : entry.primary
          ? "PK"
          : "关系";
      return { text: `${prefix}  ${entry.name}`, column: entry.name };
    });
  return ordered.length === 0
    ? [{ text: "无主键或关系列", column: null }]
    : ordered;
}

function truncateDiagramText(value, maximumUnits = 28) {
  let result = "";
  let units = 0;
  for (const character of cleanText(value)) {
    const next = character.codePointAt(0) <= 0xff ? 1 : 2;
    if (units + next > maximumUnits) return `${result}…`;
    result += character;
    units += next;
  }
  return result;
}

function diagramRelationLabel(relation) {
  if (relation.kind === "logical") {
    return relation.label === ""
      ? "逻辑关系"
      : `逻辑 · ${truncateDiagramText(relation.label)}`;
  }
  return `${relation.childUnique ? "1:1" : "N:1"}${relation.nullable ? " ○" : ""}`;
}

function diagramPortY(node, column) {
  if (column === null || column === undefined) return 27;
  const index = node.lines.findIndex(
    (line) => line.column !== null && asciiKey(line.column) === asciiKey(column),
  );
  return index === -1 ? 27 : 46 + index * 19;
}

function renderDiagram(tables, relations) {
  if (tables.length === 0) {
    return `<div class="diagram-scroll"><svg class="er-diagram" width="720" height="180" viewBox="0 0 720 180" role="img" aria-label="数据库关系图为空"><text class="er-section-label" x="360" y="92" text-anchor="middle">没有表可显示</text></svg></div>`;
  }
  const indexByName = new Map(
    tables.map((table, index) => [asciiKey(table.name), index]),
  );
  const diagramNodes = tables.map((table, index) => {
    const lines = tableDiagramLines(table, relations);
    const longest = Math.max(
      displayUnits(table.name) + 10,
      ...lines.map(({ text }) => displayUnits(text)),
    );
    return {
      index,
      table,
      lines,
      width: Math.max(230, 36 + longest * 7.2),
      height: 54 + lines.length * 19,
    };
  });
  const edgeInputs = relations.map((relation, order) => {
    const fromIndex = indexByName.get(asciiKey(relation.from));
    const toIndex = indexByName.get(asciiKey(relation.to));
    const fromNode = diagramNodes[fromIndex];
    const toNode = toIndex === undefined ? null : diagramNodes[toIndex];
    const label = diagramRelationLabel(relation);
    return {
      id: relation.id,
      order,
      from: fromIndex,
      to: toIndex ?? null,
      fromY: diagramPortY(fromNode, relation.columns[0]),
      toY: toNode === null
        ? null
        : diagramPortY(toNode, relation.toColumns?.[0]),
      label,
      labelWidth: Math.max(28, 12 + displayUnits(label) * 7.2),
      labelHeight: 18,
      relation,
    };
  });
  const geometry = layoutErDiagram({
    nodes: diagramNodes.map((node) => ({
      id: node.index,
      order: node.index,
      width: node.width,
      height: node.height,
    })),
    edges: edgeInputs.map((edge) => ({
      id: edge.id,
      order: edge.order,
      from: edge.from,
      to: edge.to,
      fromY: edge.fromY,
      toY: edge.toY,
      labelWidth: edge.labelWidth,
      labelHeight: edge.labelHeight,
    })),
  });
  const geometryNodeByIndex = new Map(
    geometry.nodes.map((node) => [Number(node.id), node]),
  );
  const geometryEdgeById = new Map(
    geometry.edges.map((edge) => [String(edge.id), edge]),
  );
  const edges = edgeInputs.map((edge) => {
    const relation = edge.relation;
    const relationGeometry = geometryEdgeById.get(edge.id);
    const titleParts = [relation.kind === "physical" ? "物理外键" : "逻辑关系"];
    if (relation.kind === "physical" && !relation.resolved) {
      titleParts.push("目标不存在或不匹配");
    }
    if (relation.kind === "logical" && relation.label !== "") {
      titleParts.push(relation.label);
    }
    const labelX = relationGeometry.label.x + relationGeometry.label.width / 2;
    const labelY = relationGeometry.label.y + relationGeometry.label.height - 4;
    return `<g class="er-edge relation-${relation.kind}" data-relation-id="${relation.id}" data-kind="${relation.kind}" data-from-index="${edge.from}" data-to-index="${edge.to ?? -1}" data-from-y="${edge.fromY}" data-to-y="${edge.toY ?? 0}" data-label-width="${edge.labelWidth}" data-label-height="${edge.labelHeight}"><title>${escapeText(cleanText(titleParts.join(" · ")))}</title><path class="er-edge-path" d="${relationGeometry.path}"></path><text class="er-edge-label" x="${labelX}" y="${labelY}">${svgText(edge.label)}</text></g>`;
  }).join("");
  const nodes = diagramNodes.map((node) => {
    const nodeGeometry = geometryNodeByIndex.get(node.index);
    const kind = node.table.kind === "virtual" ? "虚拟表" : "表";
    const lines = node.lines.map(
      ({ text }, index) =>
        `<text class="er-node-column" x="16" y="${50 + index * 19}">${svgText(text)}</text>`,
    ).join("");
    return `<g class="er-node" tabindex="0" role="button" aria-pressed="false" aria-labelledby="er-node-title-${node.index}" data-table-index="${node.index}" data-node-width="${node.width}" data-node-height="${node.height}"><rect x="${nodeGeometry.x}" y="${nodeGeometry.y}" width="${node.width}" height="${node.height}" rx="10" ry="10"></rect><g class="er-node-content" transform="translate(${nodeGeometry.x} ${nodeGeometry.y})"><text id="er-node-title-${node.index}" class="er-node-title" x="16" y="23">${svgText(node.table.name)}</text><text class="er-node-kind" x="${node.width - 14}" y="22" text-anchor="end">${kind}</text>${lines}</g></g>`;
  }).join("");
  const isolatedLabel = geometry.isolatedLabel;
  return `<div class="diagram-scroll"><svg class="er-diagram" width="${geometry.width}" height="${geometry.height}" viewBox="0 0 ${geometry.width} ${geometry.height}" role="group" aria-label="数据库表关系图"><defs><marker id="arrow-physical" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="marker-physical" d="M 0 0 L 10 5 L 0 10 z"></path></marker><marker id="arrow-logical" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="marker-logical" d="M 0 0 L 10 5 L 0 10 z"></path></marker></defs><text class="er-section-label" data-isolated-label x="${isolatedLabel?.x ?? 24}" y="${isolatedLabel?.y ?? 24}"${isolatedLabel === null ? " hidden" : ""}>无关系表</text>${edges}${nodes}</svg></div>`;
}

function columnUniqueText(table, column) {
  const memberships = [];
  if (table.primaryKey.some((name) => asciiKey(name) === asciiKey(column.name))) {
    memberships.push(
      table.primaryKey.length === 1 ? "唯一（主键）" : "联合唯一（主键）",
    );
  }
  for (const unique of table.uniques) {
    if (unique.some((name) => asciiKey(name) === asciiKey(column.name))) {
      memberships.push(unique.length === 1 ? "唯一" : "联合唯一");
    }
  }
  return memberships.length === 0 ? "—" : [...new Set(memberships)].join("、");
}

function columnForeignText(table, column, foreignKeys) {
  const targets = [];
  for (const relation of foreignKeys) {
    if (asciiKey(relation.from) !== asciiKey(table.name)) continue;
    if (!relation.columns.some((name) => asciiKey(name) === asciiKey(column.name))) continue;
    targets.push(`→ ${relation.to}`);
  }
  return targets.length === 0 ? "—" : targets.map(bdi).join("、");
}

function renderColumns(table, foreignKeys) {
  if (table.columns === null) {
    return `<p class="empty-note">列未知：当前 SQLite 运行时无法加载此虚拟表模块。</p>`;
  }
  if (table.columns.length === 0) {
    return `<p class="empty-note">此表没有列。</p>`;
  }
  const rows = table.columns.map((column) => {
    const type = column.type === "" ? "未声明" : column.type;
    const generated = column.generated
      ? ` <span class="generated">生成列</span>`
      : "";
    return `<tr><td class="column-name">${bdi(column.name)}</td><td>${bdi(type)}${generated}</td><td>${column.primaryKey === null ? "—" : `#${column.primaryKey}`}</td><td>${columnForeignText(table, column, foreignKeys)}</td><td>${column.nullable ? "○ 可空" : "非空"}</td><td>${columnUniqueText(table, column)}</td></tr>`;
  }).join("");
  return `<div class="column-wrap"><table class="columns"><thead><tr><th scope="col">列</th><th scope="col">类型</th><th scope="col">主键</th><th scope="col">外键</th><th scope="col">可空</th><th scope="col">唯一</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function physicalRelationText(relation, direction) {
  const cardinality = relation.childUnique ? "1:1" : "N:1";
  const optional = relation.nullable ? " · ○ 可空" : "";
  const warning = relation.resolved
    ? ""
    : ` · <span class="warning">目标不存在或不匹配</span>`;
  const targetColumns = relation.toColumns === null
    ? "目标列未知"
    : listText(relation.toColumns);
  if (direction === "self") {
    return `<span class="relation-kind">自引用外键</span> · ${cardinality}${optional} · ${listText(relation.columns)} → ${bdi(relation.to)} (${targetColumns})${warning} · 更新 ${bdi(relation.onUpdate)} · 删除 ${bdi(relation.onDelete)}`;
  }
  if (direction === "out") {
    return `<span class="relation-kind">引用 →</span> ${bdi(relation.to)} · ${cardinality}${optional} · ${listText(relation.columns)} → ${targetColumns}${warning} · 更新 ${bdi(relation.onUpdate)} · 删除 ${bdi(relation.onDelete)}`;
  }
  return `<span class="relation-kind">被引用 ←</span> ${bdi(relation.from)} · ${cardinality}${optional} · ${listText(relation.columns)} → ${targetColumns}${warning}`;
}

function logicalRelationText(relation, direction) {
  const label = relation.label === "" ? "" : ` · 标签 ${bdi(relation.label)}`;
  if (direction === "self") {
    return `<span class="relation-kind">自关联逻辑关系</span> · ${listText(relation.columns)} → ${listText(relation.toColumns)}${label}`;
  }
  if (direction === "out") {
    return `<span class="relation-kind">逻辑 →</span> ${bdi(relation.to)} · ${listText(relation.columns)} → ${listText(relation.toColumns)}${label}`;
  }
  return `<span class="relation-kind">逻辑 ←</span> ${bdi(relation.from)} · ${listText(relation.columns)} → ${listText(relation.toColumns)}${label}`;
}

function relationRowsForTable(table, relations) {
  const rows = [];
  for (const relation of relations) {
    const from = asciiKey(relation.from) === asciiKey(table.name);
    const to = asciiKey(relation.to) === asciiKey(table.name);
    if (!from && !to) continue;
    const direction = from && to ? "self" : from ? "out" : "in";
    const content = relation.kind === "physical"
      ? physicalRelationText(relation, direction)
      : logicalRelationText(relation, direction);
    rows.push(`<li class="relation-item relation-${relation.kind}" data-relation-id="${relation.id}">${content}</li>`);
  }
  return rows;
}

function renderTableList(model, relations) {
  if (model.tables.length === 0) {
    return `<ul id="table-list" class="table-list" aria-label="数据库表详情"></ul><p class="empty-note">数据库中没有可显示的表。</p>`;
  }
  const initiallyOpen = model.tables.length <= 8 ? " open" : "";
  const values = model.tables.map((table, index) => {
    const rows = relationRowsForTable(table, relations);
    const relationContent = rows.length === 0
      ? `<p class="muted">没有关系。</p>`
      : `<ul class="relation-list">${rows.join("")}</ul>`;
    const columnCount = table.columns === null ? "列未知" : `${table.columns.length} 列`;
    const kind = table.kind === "virtual" ? "虚拟表" : "表";
    const search = [
      table.name,
      ...(table.columns?.map(({ name }) => name) ?? []),
    ].join("\n");
    return `<li><details class="table-item"${initiallyOpen} data-table-index="${index}" data-table-name="${escapeAttribute(cleanText(table.name))}" data-search="${escapeAttribute(search)}"><summary><span class="detail-marker" aria-hidden="true"></span><span class="table-primary"><span class="table-title">${bdi(table.name)}</span></span> <span class="table-meta"><span class="pill">${kind}</span><span class="pill">${columnCount}</span><span class="pill">${rows.length} 条关系说明</span></span></summary><div class="table-body">${renderColumns(table, model.foreignKeys)}<h3 class="relation-heading">关系文字说明</h3>${relationContent}</div></details></li>`;
  }).join("");
  return `<ul id="table-list" class="table-list" aria-label="数据库表详情">${values}</ul>`;
}

function renderViews(views) {
  const content = views.length === 0
    ? `<p class="muted">没有视图。</p>`
    : `<ul class="views">${views.map((view) => `<li>${bdi(view)}</li>`).join("")}</ul>`;
  return `<section class="content-section" aria-labelledby="views-heading"><div class="section-heading"><h2 id="views-heading">视图</h2><p>${views.length} 个；不参与关系图</p></div>${content}</section>`;
}

export function renderErHtml(snapshot, options) {
  const model = validateSnapshot(snapshot);
  const checkedOptions = validateOptions(options);
  const relations = [...model.foreignKeys, ...model.logicalRelations];
  const csp = `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; script-src 'sha256-${SCRIPT_HASH}'; img-src 'none'; connect-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

  return `<!doctype html>
<!-- pm-skill:er-html v1 -->
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(csp)}">
<title>数据库关系视图</title>
<style>${STYLE}</style>
</head>
<body>
<main class="page">
<div class="shell">
<header class="hero">
<p class="eyebrow">数据库关系</p>
<h1>${bdi(model.name)}</h1>
<ul class="snapshot-meta" aria-label="快照信息">
<li>生成于 ${bdi(checkedOptions.generatedAt)}</li>
<li>只读快照</li>
<li>仅结构，不含数据行</li>
</ul>
</header>
<div class="overview">
<section class="card" aria-labelledby="er-summary-heading">
<h2 id="er-summary-heading">结构概览</h2>
<ul class="totals">
<li><span>数据库对象</span><strong>${model.tables.length} 张表</strong></li>
<li><span>数据库声明</span><strong>${model.foreignKeys.length} 个外键</strong></li>
<li><span>供应关系</span><strong>${model.logicalRelations.length} 个逻辑关系</strong></li>
<li><span>筛选排除</span><strong>${model.excluded} 张表</strong></li>
</ul>
</section>
<section class="card" aria-labelledby="er-legend-heading">
<h2 id="er-legend-heading">图例</h2>
<ul class="legend">
<li><span class="legend-line" aria-hidden="true"></span><span>实线：物理外键；箭头从子表指向父表</span></li>
<li><span class="legend-line logical" aria-hidden="true"></span><span>虚线：供应的逻辑关系</span></li>
<li><span class="legend-note">N:1 / 1:1 表示物理外键基数；○ 表示外键可空；逻辑关系不推断基数。</span></li>
</ul>
</section>
</div>
<section class="filters" aria-label="数据库关系筛选">
<div class="control"><label for="er-search">搜索表或列</label><input id="er-search" type="search" autocomplete="off" placeholder="不分大小写匹配表名和列名"></div>
<div class="control"><label for="relation-type">关系类型</label><select id="relation-type"><option value="all">全部关系</option><option value="physical">仅物理外键</option><option value="logical">仅逻辑关系</option></select></div>
<div class="control"><label for="selected-neighborhood">选中范围</label><label class="neighbor-toggle"><input id="selected-neighborhood" type="checkbox" disabled> 只看选中表及相邻表</label></div>
<div class="actions"><button type="button" data-clear-filters>清除</button></div>
</section>
<div class="filter-summary"><span id="filter-count" aria-live="polite">显示 ${model.tables.length} / ${model.tables.length} 张表 · 隐藏 0 条关系</span><span id="selection-status" aria-live="polite">未选中表</span><span>筛选不改变上方统计</span></div>
<section class="content-section" aria-labelledby="diagram-heading">
<div class="section-heading"><h2 id="diagram-heading">关系图</h2><p>点击或用键盘选中方框；横向滚动仅限图内。</p></div>
${renderDiagram(model.tables, relations)}
${relations.length === 0 ? '<p class="empty-note">数据库中没有物理外键或逻辑关系；所有表均单独显示。</p>' : ""}
<p id="graph-empty" class="graph-empty" hidden>关系图中没有符合条件的表。</p>
</section>
<section class="content-section" aria-labelledby="tables-heading">
<div class="section-heading"><h2 id="tables-heading">表与关系详情</h2><div class="detail-heading-tools"><p>图中的每条关系都有文字说明。</p><div class="detail-actions"><button type="button" data-expand-details>全部展开</button><button type="button" data-collapse-details>全部收起</button></div></div></div>
${renderTableList(model, relations)}
<div id="empty-results" class="empty-results" hidden><p>没有符合条件的表</p><button type="button" data-clear-filters>清除筛选</button></div>
</section>
${renderViews(model.views)}
</div>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
