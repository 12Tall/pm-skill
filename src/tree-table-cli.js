import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import { prepareSqliteCli } from "./sqlite-cli.js";
import { renderTreeTable } from "./tree-table.js";

const MAX_JSON_BYTES = 4 * 1024 * 1024;
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const FORMATS = new Set(["markdown", "text"]);
const COLUMN_NAMES = new Set([
  "id",
  "state",
  "category",
  "points",
  "leaves",
  "owner",
]);
const DEFAULT_COLUMNS = ["state", "points"];
const STATE_LABELS = {
  planned: "计划中",
  in_progress: "进行中",
  blocked: "受阻",
  done: "已完成",
  cancelled: "已取消",
};
const COLUMN_DEFINITIONS = {
  id: { title: "ID", align: "left" },
  state: { title: "状态", align: "left" },
  category: { title: "分类", align: "left" },
  points: { title: "点数", align: "right" },
  leaves: { title: "叶子完成", align: "right" },
  owner: { title: "负责人", align: "left" },
};
const COMMANDS = {
  plan: {
    required: new Set(["project"]),
    values: new Set(["project", "root", "columns", "depth", "format"]),
    flags: new Set(["unfinished"]),
  },
  json: {
    required: new Set(["file"]),
    values: new Set(["file", "format"]),
    flags: new Set(),
  },
};

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return cliError("INVALID_ARGUMENT", message);
}

function helpPayload() {
  return {
    usage:
      "node src/tree-table-cli.js plan --project ROOT [--root ID] [--columns LIST] [--depth N] [--unfinished] [--format FORMAT]\nnode src/tree-table-cli.js json --file FILE [--format FORMAT]",
    command: {
      plan:
        "plan --project ROOT [--root ID] [--columns LIST] [--depth N] [--unfinished] [--format FORMAT]",
      json: "json --file FILE [--format FORMAT]",
    },
  };
}

function parseArguments(argv) {
  if (
    (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) ||
    (argv.length === 2 &&
      Object.hasOwn(COMMANDS, argv[0]) &&
      argv[1] === "--help")
  ) {
    return { help: true };
  }
  if (argv.length === 0) throw invalid("a command is required");
  const command = argv[0];
  if (!Object.hasOwn(COMMANDS, command)) {
    throw invalid(unknownCommandMessage(Object.keys(COMMANDS)));
  }

  const definition = COMMANDS[command];
  const options = {};
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!definition.values.has(name) && !definition.flags.has(name)) {
      throw invalid(
        unknownOptionMessage([...definition.values, ...definition.flags]),
      );
    }
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");
    if (definition.flags.has(name)) {
      options[name] = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    options[name] = value;
    index += 1;
  }
  const missing = [...definition.required].filter(
    (name) => !Object.hasOwn(options, name),
  );
  if (missing.length > 0) throw invalid(missingOptionMessage(missing));
  return { command, options };
}

function exactPath(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid(`${name} must be a non-empty string`);
  }
  return value;
}

function entityId(value, name) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function formatValue(value) {
  if (value === undefined) return "markdown";
  if (!FORMATS.has(value)) throw invalid("format is invalid");
  return value;
}

function depthValue(value) {
  if (value === undefined) return null;
  if (!/^[1-9]\d*$/.test(value)) throw invalid("depth is invalid");
  const depth = Number(value);
  if (!Number.isSafeInteger(depth) || depth > 100) {
    throw invalid("depth is invalid");
  }
  return depth;
}

function columnsValue(value) {
  if (value === undefined) return [...DEFAULT_COLUMNS];
  if (value.length === 0) throw invalid("columns is invalid");
  const columns = value.split(",");
  if (
    columns.length === 0 ||
    columns.length > COLUMN_NAMES.size ||
    new Set(columns).size !== columns.length ||
    columns.some((column) => !COLUMN_NAMES.has(column))
  ) {
    throw invalid("columns is invalid");
  }
  return columns;
}

function readJsonTable(file) {
  const path = exactPath(file, "file");
  let stat;
  try {
    stat = statSync(path);
  } catch {
    throw invalid("JSON file could not be read");
  }
  if (!stat.isFile()) throw invalid("JSON file could not be read");
  if (stat.size > MAX_JSON_BYTES) throw invalid("JSON file exceeds 4 MiB");

  let bytes;
  try {
    bytes = readFileSync(path);
  } catch {
    throw invalid("JSON file could not be read");
  }
  if (bytes.length > MAX_JSON_BYTES) throw invalid("JSON file exceeds 4 MiB");

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid("JSON file must be UTF-8 JSON");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw invalid("JSON file must contain valid JSON");
  }
}

function sqliteBusy(error) {
  const primary = Number.isInteger(error?.errcode) ? error.errcode & 0xff : null;
  return (
    primary === 5 ||
    primary === 6 ||
    /database (?:is )?locked|database table is locked/i.test(
      String(error?.message ?? ""),
    )
  );
}

function readStablePlan(store, rootId) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const snapshot = store.snapshot({ rootId });
    const owners = store.owners({ rootId });
    if (snapshot.project.revision === owners.revision) {
      return { snapshot, owners };
    }
  }
  throw cliError("BUSY", "project changed while the tree table was read");
}

function ownerMap(owners) {
  const result = new Map();
  for (const group of owners.owners) {
    for (const node of group.nodes) result.set(node.id, group.owner);
  }
  return result;
}

function flattenNodes(roots) {
  const flat = [];
  const pending = [];
  for (let index = roots.length - 1; index >= 0; index -= 1) {
    pending.push({ node: roots[index], depth: 1 });
  }
  while (pending.length > 0) {
    const entry = pending.pop();
    flat.push(entry);
    for (let index = entry.node.children.length - 1; index >= 0; index -= 1) {
      pending.push({ node: entry.node.children[index], depth: entry.depth + 1 });
    }
  }
  return flat;
}

function descendantLeafCounts(flat) {
  const counts = new Map();
  for (let index = flat.length - 1; index >= 0; index -= 1) {
    const node = flat[index].node;
    if (node.children.length === 0) {
      counts.set(node.id, {
        completed: node.state === "done" ? 1 : 0,
        included: node.state === "cancelled" ? 0 : 1,
      });
      continue;
    }
    let completed = 0;
    let included = 0;
    for (const child of node.children) {
      const childCounts = counts.get(child.id);
      completed += childCounts.completed;
      included += childCounts.included;
    }
    counts.set(node.id, { completed, included });
  }
  return counts;
}

function includedNodeIds(flat, unfinished) {
  if (!unfinished) return new Set(flat.map(({ node }) => node.id));
  const included = new Set();
  for (let index = flat.length - 1; index >= 0; index -= 1) {
    const node = flat[index].node;
    if (
      (node.state !== "done" && node.state !== "cancelled") ||
      node.children.some((child) => included.has(child.id))
    ) {
      included.add(node.id);
    }
  }
  return included;
}

function cellValue(name, node, owners, leaves) {
  switch (name) {
    case "id":
      return node.id;
    case "state":
      return STATE_LABELS[node.state];
    case "category":
      return node.category;
    case "points":
      return node.children.length === 0
        ? node.effectivePoints === null
          ? "—"
          : String(node.effectivePoints)
        : "";
    case "leaves": {
      if (node.children.length === 0) return "";
      const counts = leaves.get(node.id);
      return `${counts.completed}/${counts.included}`;
    }
    case "owner":
      return owners.get(node.id) ?? "";
    default:
      throw invalid("columns is invalid");
  }
}

function planTable(snapshot, ownerAssignments, columnNames, depth, unfinished) {
  const flat = flattenNodes(snapshot.nodes);
  const leaves = descendantLeafCounts(flat);
  const included = includedNodeIds(flat, unfinished);
  const columns = [
    "任务",
    ...columnNames.map((name) => ({ ...COLUMN_DEFINITIONS[name] })),
  ];
  const rows = [];
  const pending = [];
  for (let index = snapshot.nodes.length - 1; index >= 0; index -= 1) {
    pending.push({ node: snapshot.nodes[index], level: 1, target: rows });
  }

  while (pending.length > 0) {
    const entry = pending.pop();
    if (!included.has(entry.node.id) || (depth !== null && entry.level > depth)) {
      continue;
    }
    const visibleChildren =
      depth !== null && entry.level >= depth
        ? []
        : entry.node.children.filter((child) => included.has(child.id));
    const row = {
      cells: [
        entry.node.title,
        ...columnNames.map((name) =>
          cellValue(name, entry.node, ownerAssignments, leaves),
        ),
      ],
    };
    if (visibleChildren.length > 0) row.children = [];
    entry.target.push(row);
    if (visibleChildren.length > 0) {
      for (let index = visibleChildren.length - 1; index >= 0; index -= 1) {
        pending.push({
          node: visibleChildren[index],
          level: entry.level + 1,
          target: row.children,
        });
      }
    }
  }
  return { columns, rows };
}

async function runPlan(options) {
  const project = exactPath(options.project, "project");
  const rootId = Object.hasOwn(options, "root")
    ? entityId(options.root, "root")
    : null;
  const columns = columnsValue(options.columns);
  const depth = depthValue(options.depth);
  const format = formatValue(options.format);
  const unfinished = options.unfinished === true;

  prepareSqliteCli();
  const { ProjectStore } = await import("./project-store.js");
  let store;
  try {
    store = new ProjectStore(project);
    const inputs = readStablePlan(store, rootId);
    const table = planTable(
      inputs.snapshot,
      ownerMap(inputs.owners),
      columns,
      depth,
      unfinished,
    );
    return renderTreeTable(table, { format });
  } catch (error) {
    if (sqliteBusy(error)) {
      throw cliError("BUSY", "project database remained busy for more than 5 seconds");
    }
    if (error instanceof RangeError) {
      throw invalid("plan tree exceeds the supported limits");
    }
    throw error;
  } finally {
    store?.close();
  }
}

function runJson(options) {
  const format = formatValue(options.format);
  const table = readJsonTable(options.file);
  return renderTreeTable(table, { format });
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  return parsed.command === "plan"
    ? runPlan(parsed.options)
    : runJson(parsed.options);
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message =
    typeof error?.message === "string" && error.message.length > 0
      ? error.message
      : "operation failed";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  process.stdout.on("error", (error) => {
    if (error?.code === "EPIPE") {
      process.exitCode = 0;
      return;
    }
    printFailure(error);
    process.exitCode = 1;
  });
  try {
    const result = await run(process.argv.slice(2));
    process.stdout.write(
      typeof result === "string" ? result : `${JSON.stringify(result)}\n`,
    );
  } catch (error) {
    if (error?.code !== "EPIPE") {
      printFailure(error);
      process.exitCode = 1;
    }
  }
}
