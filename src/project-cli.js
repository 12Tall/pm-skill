import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import { analyzeDependencyGraph } from "./dependency-graph.js";
import { analyzeDependencyImpact } from "./dependency-impact.js";
import { gitIgnored } from "./git-ignored.js";
import {
  normalizeOwnerLabel,
  validateBatch,
  validateInputLabel,
  validateIntakeDisposition,
  validateLabelActor,
  validateProject,
} from "./project-validation.js";
import { prepareSqliteCli } from "./sqlite-cli.js";
import { reviewSecurityBaseline } from "./security-review.js";
import {
  checkDocumentFiles,
  DOCUMENT_ID_REGEXP,
  DOCUMENT_KIND_VALUES,
} from "./document-store.js";
import { TASK_KINDS } from "./task-models.js";

const COMMANDS = {
  init: {
    required: ["project", "name", "objective"],
    allowed: ["project", "name", "objective"],
  },
  info: { required: ["project"], allowed: ["project"] },
  apply: {
    required: ["project", "file"],
    allowed: ["project", "file"],
  },
  capture: {
    required: ["project", "label"],
    allowed: ["project", "label", "text", "stdin", "id", "source", "by", "actor", "reason"],
  },
  input: {
    required: ["project", "id"],
    allowed: ["project", "id"],
  },
  tree: {
    required: ["project"],
    allowed: ["project", "root", "active", "summary"],
  },
  next: { required: ["project"], allowed: ["project"] },
  "next-task": { required: ["project"], allowed: ["project", "root"] },
  brief: {
    required: ["project"],
    allowed: ["project", "limit", "include-done"],
  },
  history: {
    required: ["project"],
    allowed: ["project", "after", "limit"],
  },
  workload: {
    required: ["project", "id"],
    allowed: ["project", "id"],
  },
  progress: {
    required: ["project"],
    allowed: ["project", "root"],
  },
  owners: {
    required: ["project"],
    allowed: ["project", "root", "owner"],
  },
  "kind-suggest": {
    required: ["project"],
    allowed: ["project", "root"],
  },
  "kind-apply": {
    required: ["project", "input", "expected-revision", "actor"],
    allowed: ["project", "input", "expected-revision", "actor", "root"],
  },
  "kind-prepare": {
    required: ["project"],
    allowed: ["project", "root"],
  },
  "kind-preview": {
    required: ["project", "file"],
    allowed: ["project", "file"],
  },
  "kind-confirm": {
    required: ["project", "file", "input", "expected-revision", "actor"],
    allowed: ["project", "file", "input", "expected-revision", "actor", "only"],
  },
  kinds: {
    required: ["project"],
    allowed: ["project", "root", "kind"],
  },
  intake: {
    required: ["project"],
    allowed: ["project", "disposition"],
  },
  labels: {
    required: ["project"],
    allowed: ["project", "label", "by"],
  },
  dependencies: {
    required: ["project"],
    allowed: ["project", "file", "stored"],
  },
  impact: {
    required: ["project", "changed"],
    allowed: ["project", "file", "stored", "changed"],
  },
  record: {
    required: ["project", "id"],
    allowed: ["project", "id"],
  },
  records: {
    required: ["project"],
    allowed: ["project", "kind", "state", "after", "limit"],
  },
  constraints: {
    required: ["project"],
    allowed: ["project", "status", "node"],
  },
  constraint: {
    required: ["project", "id"],
    allowed: ["project", "id"],
  },
  "security-review": {
    required: ["project", "input", "expected-revision", "actor"],
    allowed: ["project", "input", "expected-revision", "actor"],
  },
  reviews: {
    required: ["project"],
    allowed: ["project", "node", "state"],
  },
  verifications: {
    required: ["project"],
    allowed: ["project", "constraint", "node"],
  },
  docs: {
    required: ["project"],
    allowed: ["project", "kind", "node"],
  },
  doc: {
    required: ["project", "id"],
    allowed: ["project", "id"],
  },
  "doc-check": {
    required: ["project"],
    allowed: ["project"],
  },
};

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function helpPayload() {
  return {
    usage: "node src/project-cli.js <command> --project ROOT [options]",
    commands: {
      init: "--project ROOT --name NAME --objective TEXT",
      info: "--project ROOT",
      apply: "--project ROOT --file JSON|-",
      capture: "--project ROOT --label feature|bug|docs|question|other (--text TEXT | --stdin) [--id ID] [--source SOURCE] [--by agent|user] [--actor NAME] [--reason TEXT]",
      input: "--project ROOT --id ID",
      tree: "--project ROOT [--root ID] [--active] [--summary]",
      next: "--project ROOT",
      "next-task": "--project ROOT [--root ID]",
      brief: "--project ROOT [--limit N] [--include-done]",
      history: "--project ROOT [--after N] [--limit N]",
      workload: "--project ROOT --id NODE_ID",
      progress: "--project ROOT [--root NODE_ID]",
      dependencies: "--project ROOT --file GRAPH_JSON",
      "dependencies --stored": "--project ROOT --stored",
      impact: "--project ROOT --file GRAPH_JSON --changed ID[,ID...]",
      "impact --stored": "--project ROOT --stored --changed ID[,ID...]",
      owners: "--project ROOT [--root ID] [--owner NAME]",
      "kind-suggest": "--project ROOT [--root ID]",
      "kind-apply": "--project ROOT --input ID --expected-revision N --actor NAME [--root ID]",
      "kind-prepare": "--project ROOT [--root ID]",
      "kind-preview": "--project ROOT --file PROPOSAL_JSON|-",
      "kind-confirm": "--project ROOT --file PROPOSAL_JSON|- --input ID --expected-revision N --actor NAME [--only ID[,ID...]]",
      kinds: "--project ROOT [--root ID] [--kind KIND]",
      intake: "--project ROOT [--disposition pending|accepted|deferred]",
      labels: "--project ROOT [--label L] [--by agent|user]",
      record: "--project ROOT --id RECORD_ID",
      records: "--project ROOT [--kind issue|risk] [--state open|closed] [--after ID] [--limit N]",
      constraints: "--project ROOT [--status proposed|confirmed|retired] [--node ID]",
      constraint: "--project ROOT --id ID",
      "security-review": "--project ROOT --input ID --expected-revision N --actor NAME",
      reviews: "--project ROOT [--node ID] [--state open|resolved]",
      verifications: "--project ROOT [--constraint ID] [--node ID]",
      docs: "--project ROOT [--kind KIND] [--node ID]",
      doc: "--project ROOT --id ID",
      "doc-check": "--project ROOT",
    },
    examples: {
      dependencies:
        "node src/project-cli.js dependencies --project /path/to/project --file /path/to/dependency-graph.json",
      impact:
        "node src/project-cli.js impact --project /path/to/project --file /path/to/dependency-graph.json --changed BUILD,TEST",
    },
  };
}

function parseArguments(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) {
    return { help: true };
  }
  if (argv.length === 0) {
    throw cliError("INVALID_ARGUMENT", "a command is required");
  }
  const command = argv[0];
  if (!Object.hasOwn(COMMANDS, command)) {
    throw cliError(
      "INVALID_ARGUMENT",
      unknownCommandMessage(Object.keys(COMMANDS)),
    );
  }
  const definition = COMMANDS[command];
  const options = {};
  for (let index = 1; index < argv.length; ) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw cliError("INVALID_ARGUMENT", "unexpected positional argument");
    }
    const name = token.slice(2);
    if (!definition.allowed.includes(name)) {
      throw cliError("INVALID_ARGUMENT", unknownOptionMessage(definition.allowed));
    }
    if (Object.hasOwn(options, name)) {
      throw cliError("INVALID_ARGUMENT", "duplicate option");
    }
    if (["stored", "stdin", "include-done", "active", "summary"].includes(name)) {
      options[name] = true;
      index += 1;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw cliError("INVALID_ARGUMENT", missingOptionMessage([name], "option value is missing"));
    }
    options[name] = value;
    index += 2;
  }
  const missing = definition.required.filter(
    (name) => !Object.hasOwn(options, name),
  );
  if (missing.length > 0) {
    throw cliError("INVALID_ARGUMENT", missingOptionMessage(missing));
  }
  return { command, options };
}

function exactPath(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw cliError("INVALID_ARGUMENT", `${name} must be a non-empty string`);
  }
  return value;
}

function actorValue(value) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw cliError("INVALID_ARGUMENT", "actor must be a non-empty string");
  }
  return value.trim();
}

function idValue(value, name) {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(value)) {
    throw cliError("INVALID_ARGUMENT", `${name} is invalid`);
  }
  return value;
}

function documentIdValue(value, name) {
  if (typeof value !== "string" || !DOCUMENT_ID_REGEXP.test(value)) {
    throw cliError("INVALID_ARGUMENT", `${name} is invalid`);
  }
  return value;
}

function enumValue(value, allowed, name) {
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw cliError("INVALID_ARGUMENT", `${name} is invalid; allowed: ${allowed.join(", ")}`);
  }
  return value;
}


function captureText(options) {
  const hasText = Object.hasOwn(options, "text");
  const hasStdin = options.stdin === true;
  if (hasText === hasStdin) {
    throw cliError("INVALID_ARGUMENT", "exactly one of --text or --stdin is required");
  }
  if (hasText) return options.text;
  try {
    return readFileSync(0, "utf8");
  } catch {
    throw cliError("INVALID_ARGUMENT", "stdin could not be read");
  }
}

function integerValue(value, name, { zero = false, max = null } = {}) {
  const pattern = zero ? /^(0|[1-9]\d*)$/ : /^[1-9]\d*$/;
  if (typeof value !== "string" || !pattern.test(value)) {
    throw cliError("INVALID_ARGUMENT", `${name} is invalid`);
  }
  const number = Number(value);
  if (
    !Number.isSafeInteger(number) ||
    (!zero && number < 1) ||
    (max !== null && number > max)
  ) {
    throw cliError("INVALID_ARGUMENT", `${name} is invalid`);
  }
  return number;
}

function readJson(path, { stdin = false } = {}) {
  let text;
  try {
    text = readFileSync(stdin && path === "-" ? 0 : path, "utf8");
  } catch {
    throw cliError("INVALID_ARGUMENT", "JSON file could not be read");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw cliError("INVALID_ARGUMENT", "JSON file is invalid");
  }
}

const MAX_PROPOSAL_BYTES = 1024 * 1024;

function readProposal(path) {
  let bytes;
  try {
    bytes = readFileSync(path === "-" ? 0 : path);
  } catch {
    throw cliError("INVALID_ARGUMENT", "proposal file could not be read");
  }
  if (bytes.length > MAX_PROPOSAL_BYTES) {
    throw cliError("INVALID_ARGUMENT", "proposal file is larger than 1 MiB");
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw cliError("INVALID_ARGUMENT", "proposal file is not valid UTF-8");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw cliError("INVALID_ARGUMENT", "proposal file is not valid JSON");
  }
}

function onlyNodeIds(value) {
  if (typeof value !== "string" || value.length === 0) {
    throw cliError("INVALID_ARGUMENT", "only must contain at least one node ID");
  }
  return value.split(",").map((id) => idValue(id, "only"));
}

function splitChangedNodeIds(value) {
  if (typeof value !== "string" || value.length === 0) {
    throw cliError("INVALID_ARGUMENT", "changed must contain at least one node ID");
  }
  const nodeIds = value.split(",");
  if (nodeIds.some((id) => id.length === 0)) {
    throw cliError("INVALID_ARGUMENT", "changed contains an empty node ID");
  }
  return nodeIds;
}

function querySource(options) {
  const hasFile = Object.hasOwn(options, "file");
  const hasStored = options.stored === true;
  if (!hasFile && !hasStored) {
    throw cliError(
      "INVALID_ARGUMENT",
      "required option is missing; one of: --file, --stored",
    );
  }
  if (hasFile && hasStored) {
    throw cliError("INVALID_ARGUMENT", "file and stored cannot be combined");
  }
  return hasStored ? "stored" : "file";
}

function storedChangedNodeIds(value) {
  const nodeIds = splitChangedNodeIds(value);
  if (nodeIds.length > 1000 || new Set(nodeIds).size !== nodeIds.length) {
    throw cliError("INVALID_ARGUMENT", "changed is invalid");
  }
  for (const nodeId of nodeIds) idValue(nodeId, "changed");
  return nodeIds;
}

function projectNodesForGraph(store, graphNodeIds) {
  const nodesById = new Map();
  const pending = [...store.tree()];
  while (pending.length > 0) {
    const node = pending.pop();
    nodesById.set(node.id, {
      id: node.id,
      title: node.title,
      state: node.state,
    });
    for (const child of node.children) pending.push(child);
  }
  for (const nodeId of graphNodeIds) {
    if (!nodesById.has(nodeId)) {
      throw cliError("NOT_FOUND", "dependency graph node was not found in project tree");
    }
  }
  return nodesById;
}

function selectProjectNodes(nodeIds, nodesById) {
  return nodeIds.map((nodeId) => nodesById.get(nodeId));
}

function prepare(command, options) {
  const projectDir = exactPath(options.project, "project");
  switch (command) {
    case "init": {
      const project = validateProject({
        name: options.name,
        objective: options.objective,
      });
      return {
        execute: ({ ProjectStore }) => {
          const initialized = ProjectStore.initialize(projectDir, project);
          return {
            ...initialized,
            gitIgnored: gitIgnored(initialized.dbPath),
          };
        },
      };
    }
    case "info":
      return { execute: ({ store }) => store.info() };
    case "apply": {
      const file = exactPath(options.file, "file");
      const batch = validateBatch(readJson(file, { stdin: true }));
      return { execute: ({ store }) => store.apply(batch) };
    }
    case "capture": {
      const request = {
        text: captureText(options),
        label: validateInputLabel(options.label),
      };
      if (Object.hasOwn(options, "id")) request.id = idValue(options.id, "id");
      if (Object.hasOwn(options, "source")) request.source = options.source;
      if (Object.hasOwn(options, "by")) {
        request.by = validateLabelActor(options.by, "by");
      }
      if (Object.hasOwn(options, "actor")) request.actor = actorValue(options.actor);
      if (Object.hasOwn(options, "reason")) request.reason = options.reason;
      return { execute: ({ store }) => store.captureInput(request) };
    }
    case "input": {
      const id = idValue(options.id, "id");
      return { execute: ({ store }) => store.input(id) };
    }
    case "tree": {
      const rootId = Object.hasOwn(options, "root")
        ? idValue(options.root, "root")
        : null;
      return {
        execute: ({ store }) => store.tree({
          rootId,
          active: options.active === true,
          summary: options.summary === true,
        }),
      };
    }
    case "next":
      return { execute: ({ store }) => store.nextQuestion() };
    case "next-task": {
      const rootId = Object.hasOwn(options, "root")
        ? idValue(options.root, "root")
        : null;
      return { execute: ({ store }) => store.nextTask({ rootId }) };
    }
    case "brief": {
      const limit = Object.hasOwn(options, "limit")
        ? integerValue(options.limit, "limit", { max: 50 })
        : 10;
      return {
        execute: ({ store }) => store.brief({
          limit,
          includeDone: options["include-done"] === true,
        }),
      };
    }
    case "history": {
      const after = Object.hasOwn(options, "after")
        ? integerValue(options.after, "after", { zero: true })
        : 0;
      const limit = Object.hasOwn(options, "limit")
        ? integerValue(options.limit, "limit", { max: 50 })
        : 20;
      return { execute: ({ store }) => store.history({ after, limit }) };
    }
    case "workload": {
      const id = idValue(options.id, "id");
      return { execute: ({ store }) => store.workload(id) };
    }
    case "progress": {
      const rootId = Object.hasOwn(options, "root")
        ? idValue(options.root, "root")
        : null;
      return { execute: ({ store }) => store.progress({ rootId }) };
    }
    case "owners": {
      const query = {};
      if (Object.hasOwn(options, "root")) {
        query.rootId = idValue(options.root, "root");
      }
      if (Object.hasOwn(options, "owner")) {
        query.owner = normalizeOwnerLabel(options.owner, "owner");
      }
      return { execute: ({ store }) => store.owners(query) };
    }
    case "kind-suggest": {
      const query = {};
      if (Object.hasOwn(options, "root")) {
        query.rootId = idValue(options.root, "root");
      }
      return { execute: ({ store }) => store.kindSuggestions(query) };
    }
    case "kind-apply": {
      const request = {
        inputId: idValue(options.input, "input"),
        expectedRevision: integerValue(
          options["expected-revision"],
          "expected-revision",
        ),
        actor: actorValue(options.actor),
      };
      if (Object.hasOwn(options, "root")) {
        request.rootId = idValue(options.root, "root");
      }
      return { execute: ({ store }) => store.applyKindSuggestions(request) };
    }
    case "kind-prepare": {
      const query = {};
      if (Object.hasOwn(options, "root")) {
        query.rootId = idValue(options.root, "root");
      }
      return { execute: ({ store }) => store.kindProposalRequest(query) };
    }
    case "kind-preview": {
      const proposal = readProposal(exactPath(options.file, "file"));
      return { execute: ({ store }) => store.previewKindProposal(proposal) };
    }
    case "kind-confirm": {
      const request = {
        proposal: readProposal(exactPath(options.file, "file")),
        inputId: idValue(options.input, "input"),
        expectedRevision: integerValue(
          options["expected-revision"],
          "expected-revision",
        ),
        actor: actorValue(options.actor),
      };
      if (Object.hasOwn(options, "only")) {
        request.nodeIds = onlyNodeIds(options.only);
      }
      return { execute: ({ store }) => store.applyKindProposal(request) };
    }
    case "kinds": {
      const query = {};
      if (Object.hasOwn(options, "root")) {
        query.rootId = idValue(options.root, "root");
      }
      if (Object.hasOwn(options, "kind")) {
        query.kind = enumValue(options.kind, TASK_KINDS, "kind");
      }
      return { execute: ({ store }) => store.kinds(query) };
    }
    case "intake": {
      const query = {};
      if (Object.hasOwn(options, "disposition")) {
        query.disposition = validateIntakeDisposition(
          options.disposition,
          "disposition",
        );
      }
      return { execute: ({ store }) => store.intake(query) };
    }
    case "labels": {
      const query = {};
      if (Object.hasOwn(options, "label")) {
        query.label = validateInputLabel(options.label, "label");
      }
      if (Object.hasOwn(options, "by")) {
        query.by = validateLabelActor(options.by, "by");
      }
      return { execute: ({ store }) => store.labels(query) };
    }
    case "dependencies": {
      if (querySource(options) === "stored") {
        return { execute: ({ store }) => store.dependencies() };
      }
      const file = exactPath(options.file, "file");
      const analysis = analyzeDependencyGraph(readJson(file));
      return {
        execute: ({ store }) => {
          const nodesById = projectNodesForGraph(store, analysis.graph.nodeIds);
          return {
            topologicalOrder: selectProjectNodes(
              analysis.topologicalOrder,
              nodesById,
            ),
          };
        },
      };
    }
    case "impact": {
      if (querySource(options) === "stored") {
        const changedNodeIds = storedChangedNodeIds(options.changed);
        return {
          execute: ({ store }) => store.dependencyImpact(changedNodeIds),
        };
      }
      const file = exactPath(options.file, "file");
      const graph = readJson(file);
      const changedNodeIds = splitChangedNodeIds(options.changed);
      const analysis = analyzeDependencyImpact({
        contract: "pm.dependency-impact-request",
        version: 1,
        graph,
        changedNodeIds,
      });
      return {
        execute: ({ store }) => {
          const nodesById = projectNodesForGraph(store, analysis.graph.nodeIds);
          return {
            changedNodes: selectProjectNodes(analysis.changedNodeIds, nodesById),
            impactedNodes: selectProjectNodes(analysis.impactedNodeIds, nodesById),
          };
        },
      };
    }
    case "record": {
      const id = idValue(options.id, "id");
      return { execute: ({ store }) => store.record(id) };
    }
    case "records": {
      const kind = Object.hasOwn(options, "kind")
        ? enumValue(options.kind, ["issue", "risk"], "kind")
        : null;
      const state = Object.hasOwn(options, "state")
        ? enumValue(options.state, ["open", "closed"], "state")
        : null;
      const afterId = Object.hasOwn(options, "after")
        ? idValue(options.after, "after")
        : null;
      const limit = Object.hasOwn(options, "limit")
        ? integerValue(options.limit, "limit", { max: 50 })
        : 20;
      return {
        execute: ({ store }) => store.records({ kind, state, afterId, limit }),
      };
    }
    case "constraints": {
      const query = {};
      if (Object.hasOwn(options, "status")) {
        query.status = enumValue(
          options.status,
          ["proposed", "confirmed", "retired"],
          "status",
        );
      }
      if (Object.hasOwn(options, "node")) {
        query.nodeId = idValue(options.node, "node");
      }
      return { execute: ({ store }) => store.constraints(query) };
    }
    case "constraint": {
      const id = idValue(options.id, "id");
      return { execute: ({ store }) => store.constraint(id) };
    }
    case "security-review": {
      const request = {
        inputId: idValue(options.input, "input"),
        expectedRevision: integerValue(options["expected-revision"], "expected-revision"),
        actor: actorValue(options.actor),
      };
      return { execute: ({ store }) => reviewSecurityBaseline(store, request) };
    }
    case "reviews": {
      const query = {};
      if (Object.hasOwn(options, "node")) {
        query.nodeId = idValue(options.node, "node");
      }
      if (Object.hasOwn(options, "state")) {
        query.state = enumValue(options.state, ["open", "resolved"], "state");
      }
      return { execute: ({ store }) => store.reviews(query) };
    }
    case "verifications": {
      const query = {};
      if (Object.hasOwn(options, "constraint")) {
        query.constraintId = idValue(options.constraint, "constraint");
      }
      if (Object.hasOwn(options, "node")) {
        query.nodeId = idValue(options.node, "node");
      }
      return { execute: ({ store }) => store.verifications(query) };
    }
    case "docs": {
      const query = {};
      if (Object.hasOwn(options, "kind")) {
        query.kind = enumValue(options.kind, DOCUMENT_KIND_VALUES, "kind");
      }
      if (Object.hasOwn(options, "node")) {
        query.nodeId = idValue(options.node, "node");
      }
      return { execute: ({ store }) => store.listDocuments(query) };
    }
    case "doc": {
      const id = documentIdValue(options.id, "id");
      return { execute: ({ store }) => store.readDocument(id) };
    }
    case "doc-check":
      return {
        execute: ({ store }) =>
          checkDocumentFiles(projectDir, store.listDocuments({ kind: "file" })),
      };
    default:
      throw cliError(
        "INVALID_ARGUMENT",
        unknownCommandMessage(Object.keys(COMMANDS)),
      );
  }
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  const projectDir = exactPath(parsed.options.project, "project");
  const operation = prepare(parsed.command, parsed.options);
  prepareSqliteCli();
  const { ProjectStore } = await import("./project-store.js");
  if (parsed.command === "init") return operation.execute({ ProjectStore });

  const store = new ProjectStore(projectDir);
  try {
    return operation.execute({ store });
  } finally {
    store.close();
  }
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
  try {
    process.stdout.write(`${JSON.stringify(await run(process.argv.slice(2)))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
