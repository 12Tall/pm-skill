import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const projectCliPath = fileURLToPath(
  new URL("../../src/project-cli.js", import.meta.url),
);
const readmePath = fileURLToPath(new URL("../../README.md", import.meta.url));
// The full capability table moved from README to docs/capabilities.md (README links to it).
const capabilitiesPath = fileURLToPath(new URL("../../docs/capabilities.md", import.meta.url));
const projectDatabaseDocPath = fileURLToPath(
  new URL("../../docs/project-database.md", import.meta.url),
);

function temporaryRoot(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function freshProject(t, prefix = "pm-dependency-cli-") {
  const root = temporaryRoot(t, prefix);
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  return { root, project };
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [projectCliPath, ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 15_000,
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function assertCompleted(result, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.notEqual(result.status, null, `${label}: missing exit status`);
}

function parseSingleJsonLine(text, label) {
  assert.equal(typeof text, "string", `${label}: output must be text`);
  assert.equal(text.endsWith("\n"), true, `${label}: output must end with one newline`);
  const line = text.slice(0, -1);
  assert.notEqual(line, "", `${label}: JSON line must not be empty`);
  assert.equal(line.includes("\n"), false, `${label}: output must contain one line`);
  assert.equal(line.includes("\r"), false, `${label}: output must not contain CR`);
  return JSON.parse(line);
}

function successPayload(result, label = "CLI success") {
  assertCompleted(result, label);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  return parseSingleJsonLine(result.stdout, `${label} stdout`);
}

function assertExactSuccess(result, expected, label = "CLI success") {
  const payload = successPayload(result, label);
  assert.deepEqual(payload, expected, `${label}: unexpected payload`);
  assert.equal(
    result.stdout,
    `${JSON.stringify(expected)}\n`,
    `${label}: stdout must be exactly one canonical JSON line`,
  );
  return payload;
}

function failurePayload(result, code, label = "CLI failure") {
  assertCompleted(result, label);
  assert.notEqual(result.status, 0, `${label}: exit status must be nonzero`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = parseSingleJsonLine(result.stderr, `${label} stderr`);
  assert.deepEqual(Object.keys(payload), ["error"], `${label}: unexpected envelope`);
  assert.deepEqual(
    Object.keys(payload.error),
    ["code", "message"],
    `${label}: unexpected error fields`,
  );
  assert.equal(payload.error.code, code, `${label}: unexpected error code`);
  assert.equal(typeof payload.error.message, "string", `${label}: missing message`);
  assert.notEqual(payload.error.message, "", `${label}: empty message`);
  return payload;
}

function writeJson(root, name, value) {
  const path = join(root, name);
  writeFileSync(path, `${JSON.stringify(value)}\n`);
  return path;
}

function edge(prerequisiteId, dependentId) {
  return { prerequisiteId, dependentId };
}

function graph(nodeIds = [], edges = []) {
  return {
    contract: "pm.dependency-graph",
    version: 1,
    nodeIds,
    edges,
  };
}

const nodeMetadata = {
  "A-UPSTREAM": {
    id: "A-UPSTREAM",
    title: "Prepare source",
    state: "planned",
  },
  "B-BUILD": {
    id: "B-BUILD",
    title: "Build package",
    state: "in_progress",
  },
  "C-DOCS": {
    id: "C-DOCS",
    title: "Write docs",
    state: "cancelled",
  },
  "D-TEST": {
    id: "D-TEST",
    title: "Integration tests",
    state: "blocked",
  },
  "E-DEPLOY": {
    id: "E-DEPLOY",
    title: "Deploy release",
    state: "planned",
  },
  "P-CHILD": {
    id: "P-CHILD",
    title: "Plan child without dependency edge",
    state: "cancelled",
  },
  "P-PARENT": {
    id: "P-PARENT",
    title: "Plan parent without dependency edge",
    state: "planned",
  },
  "Z-UNRELATED": {
    id: "Z-UNRELATED",
    title: "Nested tree child without dependency edge",
    state: "done",
  },
  OUTSIDE: {
    id: "OUTSIDE",
    title: "Project node outside supplied graph",
    state: "planned",
  },
};

function metadata(ids) {
  return ids.map((id) => nodeMetadata[id]);
}

function suppliedGraph() {
  return graph(
    [
      "Z-UNRELATED",
      "P-PARENT",
      "E-DEPLOY",
      "B-BUILD",
      "P-CHILD",
      "D-TEST",
      "A-UPSTREAM",
      "C-DOCS",
    ],
    [
      edge("D-TEST", "E-DEPLOY"),
      edge("B-BUILD", "C-DOCS"),
      edge("A-UPSTREAM", "B-BUILD"),
      edge("B-BUILD", "D-TEST"),
    ],
  );
}

function initializeFixture(t, prefix = "pm-dependency-cli-fixture-") {
  const fixture = freshProject(t, prefix);
  const initialized = runCli([
    "init",
    "--project",
    fixture.project,
    "--name",
    "Synthetic dependency CLI project",
    "--objective",
    "Exercise read-only dependency and impact queries",
  ]);
  const initializedPayload = successPayload(initialized, "initialize fixture");
  assert.equal(initializedPayload.revision, 1);

  const batch = {
    expectedRevision: 1,
    actor: "independent-dependency-cli-tester",
    reason: "create a nested synthetic plan with varied states",
    changes: [
      { op: "node.add", id: "SCOPE", title: "Synthetic scope container" },
      {
        op: "node.add",
        id: "B-BUILD",
        parentId: "SCOPE",
        title: nodeMetadata["B-BUILD"].title,
        state: nodeMetadata["B-BUILD"].state,
        acceptance: "A package can be built",
      },
      {
        op: "node.add",
        id: "Z-UNRELATED",
        parentId: "B-BUILD",
        title: nodeMetadata["Z-UNRELATED"].title,
        state: nodeMetadata["Z-UNRELATED"].state,
        acceptance: "The unrelated nested task is accepted",
        evidence: "Synthetic evidence checked by the fixture",
      },
      {
        op: "node.add",
        id: "D-TEST",
        parentId: "SCOPE",
        title: nodeMetadata["D-TEST"].title,
        state: nodeMetadata["D-TEST"].state,
      },
      {
        op: "node.add",
        id: "E-DEPLOY",
        parentId: "D-TEST",
        title: nodeMetadata["E-DEPLOY"].title,
      },
      {
        op: "node.add",
        id: "P-PARENT",
        title: nodeMetadata["P-PARENT"].title,
      },
      {
        op: "node.add",
        id: "P-CHILD",
        parentId: "P-PARENT",
        title: nodeMetadata["P-CHILD"].title,
        state: nodeMetadata["P-CHILD"].state,
      },
      {
        op: "node.add",
        id: "A-UPSTREAM",
        title: nodeMetadata["A-UPSTREAM"].title,
      },
      {
        op: "node.add",
        id: "C-DOCS",
        title: nodeMetadata["C-DOCS"].title,
        state: nodeMetadata["C-DOCS"].state,
      },
      {
        op: "node.add",
        id: "OUTSIDE",
        title: nodeMetadata.OUTSIDE.title,
      },
    ],
  };
  const batchPath = writeJson(fixture.root, "synthetic nodes.json", batch);
  assertExactSuccess(
    runCli(["apply", "--project", fixture.project, "--file", batchPath]),
    { revision: 2, applied: batch.changes.length },
    "apply fixture nodes",
  );
  return fixture;
}

function plainRows(rows) {
  return rows.map((row) => ({ ...row }));
}

function databaseSnapshot(project) {
  const pmDirectory = join(project, ".pm");
  const databasePath = join(pmDirectory, "project.sqlite");
  const db = new DatabaseSync(databasePath);
  let logical;
  try {
    logical = {
      schema: plainRows(
        db
          .prepare(
            "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name",
          )
          .all(),
      ),
      meta: {
        ...db
          .prepare(
            "SELECT project_id, name, objective, revision, created_at, updated_at FROM pm_project_meta WHERE id = 1",
          )
          .get(),
      },
      history: plainRows(
        db
          .prepare(
            "SELECT revision, actor, reason, changes_json, created_at FROM pm_project_history ORDER BY revision",
          )
          .all(),
      ),
      nodes: plainRows(
        db
          .prepare(
            "SELECT id, parent_id, title, state, acceptance, evidence FROM pm_project_nodes ORDER BY id",
          )
          .all(),
      ),
      pragmas: {
        schemaVersion: db.prepare("PRAGMA schema_version").get().schema_version,
        userVersion: db.prepare("PRAGMA user_version").get().user_version,
        applicationId: db.prepare("PRAGMA application_id").get().application_id,
      },
    };
  } finally {
    db.close();
  }
  return {
    bytes: readFileSync(databasePath),
    files: readdirSync(pmDirectory).sort(),
    logical,
  };
}

function assertDatabaseUnchanged(before, after, label) {
  assert.equal(after.bytes.equals(before.bytes), true, `${label}: database bytes changed`);
  assert.deepEqual(after.files, before.files, `${label}: database sidecar files changed`);
  assert.deepEqual(after.logical.schema, before.logical.schema, `${label}: schema changed`);
  assert.deepEqual(after.logical.meta, before.logical.meta, `${label}: metadata/revision changed`);
  assert.deepEqual(after.logical.history, before.logical.history, `${label}: history changed`);
  assert.deepEqual(after.logical.nodes, before.logical.nodes, `${label}: node state changed`);
  assert.deepEqual(after.logical.pragmas, before.logical.pragmas, `${label}: pragmas changed`);
}

test("dependencies and impact expose exact nested metadata with deterministic explicit-edge ordering", (t) => {
  const fixture = initializeFixture(t, "pm-dependency-cli-success-");
  const firstGraph = suppliedGraph();
  const secondGraph = graph(
    [...firstGraph.nodeIds].reverse(),
    [...firstGraph.edges].reverse().map(({ prerequisiteId, dependentId }) => ({
      dependentId,
      prerequisiteId,
    })),
  );
  const firstPath = writeJson(fixture.root, "graph first.json", firstGraph);
  const secondPath = writeJson(fixture.root, "graph permuted.json", secondGraph);

  const expectedDependencies = {
    topologicalOrder: metadata([
      "A-UPSTREAM",
      "B-BUILD",
      "C-DOCS",
      "D-TEST",
      "E-DEPLOY",
      "P-CHILD",
      "P-PARENT",
      "Z-UNRELATED",
    ]),
  };
  assertExactSuccess(
    runCli(["dependencies", "--project", fixture.project, "--file", firstPath]),
    expectedDependencies,
    "dependencies original ordering",
  );
  assertExactSuccess(
    runCli(["dependencies", "--project", fixture.project, "--file", secondPath]),
    expectedDependencies,
    "dependencies permuted ordering",
  );

  const expectedImpact = {
    changedNodes: metadata(["A-UPSTREAM", "B-BUILD"]),
    impactedNodes: metadata(["C-DOCS", "D-TEST", "E-DEPLOY"]),
  };
  assertExactSuccess(
    runCli([
      "impact",
      "--project",
      fixture.project,
      "--file",
      firstPath,
      "--changed",
      "B-BUILD,A-UPSTREAM",
    ]),
    expectedImpact,
    "impact original ordering",
  );
  assertExactSuccess(
    runCli([
      "impact",
      "--project",
      fixture.project,
      "--file",
      secondPath,
      "--changed",
      "A-UPSTREAM,B-BUILD",
    ]),
    expectedImpact,
    "impact permuted ordering",
  );

  assertExactSuccess(
    runCli([
      "impact",
      "--project",
      fixture.project,
      "--file",
      firstPath,
      "--changed",
      "D-TEST",
    ]),
    {
      changedNodes: metadata(["D-TEST"]),
      impactedNodes: metadata(["E-DEPLOY"]),
    },
    "impact excludes upstream and unrelated nodes",
  );
  assertExactSuccess(
    runCli([
      "impact",
      "--project",
      fixture.project,
      "--file",
      firstPath,
      "--changed",
      "P-PARENT",
    ]),
    {
      changedNodes: metadata(["P-PARENT"]),
      impactedNodes: [],
    },
    "plan parentage does not imply dependency impact",
  );
});

test("empty and subset graphs work while all graph nodes and changed membership are validated", (t) => {
  const fixture = initializeFixture(t, "pm-dependency-cli-membership-");
  const emptyPath = writeJson(fixture.root, "empty graph.json", graph());
  assertExactSuccess(
    runCli(["dependencies", "--project", fixture.project, "--file", emptyPath]),
    { topologicalOrder: [] },
    "empty dependency graph",
  );

  const subsetPath = writeJson(
    fixture.root,
    "subset graph.json",
    graph(["E-DEPLOY", "B-BUILD"], []),
  );
  assertExactSuccess(
    runCli(["dependencies", "--project", fixture.project, "--file", subsetPath]),
    { topologicalOrder: metadata(["B-BUILD", "E-DEPLOY"]) },
    "project subset dependency graph",
  );
  assertExactSuccess(
    runCli([
      "impact",
      "--project",
      fixture.project,
      "--file",
      subsetPath,
      "--changed",
      "B-BUILD",
    ]),
    { changedNodes: metadata(["B-BUILD"]), impactedNodes: [] },
    "subset graph does not infer tree edges",
  );

  const missingId = "MISSING-SENSITIVE-NODE";
  const missingPath = writeJson(
    fixture.root,
    "missing disconnected graph.json",
    graph(["B-BUILD", missingId], []),
  );
  for (const [label, args] of [
    [
      "dependencies validate disconnected missing node",
      ["dependencies", "--project", fixture.project, "--file", missingPath],
    ],
    [
      "impact validates missing node absent from result",
      [
        "impact",
        "--project",
        fixture.project,
        "--file",
        missingPath,
        "--changed",
        "B-BUILD",
      ],
    ],
  ]) {
    const result = runCli(args);
    failurePayload(result, "NOT_FOUND", label);
    assert.equal(result.stderr.includes(missingId), false, `${label}: leaked node ID`);
  }

  const oneNodePath = writeJson(
    fixture.root,
    "one node graph.json",
    graph(["B-BUILD"], []),
  );
  failurePayload(
    runCli([
      "impact",
      "--project",
      fixture.project,
      "--file",
      oneNodePath,
      "--changed",
      "OUTSIDE",
    ]),
    "INVALID_ARGUMENT",
    "changed project node outside graph",
  );
});

test("strict files, options, positional arguments, and changed IDs fail with one safe JSON error", (t) => {
  const fixture = initializeFixture(t, "pm-dependency-cli-invalid-");
  const validPath = writeJson(fixture.root, "valid graph.json", suppliedGraph());
  const missingPath = join(fixture.root, "does-not-exist.json");
  const invalidJsonSecret = "DO_NOT_ECHO_INVALID_JSON_CONTENT";
  const invalidJsonPath = join(fixture.root, "invalid graph.json");
  writeFileSync(invalidJsonPath, `{${invalidJsonSecret}`);
  const invalidContractSecret = "DO_NOT_ECHO_GRAPH_CONTRACT_CONTENT";
  const invalidContractPath = writeJson(fixture.root, "invalid contract.json", {
    contract: invalidContractSecret,
    version: 1,
    nodeIds: [],
    edges: [],
  });
  const extraFieldPath = writeJson(fixture.root, "extra graph field.json", {
    ...graph([], []),
    extra: true,
  });
  const duplicateNodePath = writeJson(
    fixture.root,
    "duplicate graph node.json",
    graph(["B-BUILD", "B-BUILD"], []),
  );
  const unknownEndpointPath = writeJson(
    fixture.root,
    "unknown graph endpoint.json",
    graph(["B-BUILD"], [edge("B-BUILD", "D-TEST")]),
  );

  const fileCases = [
    [
      "unreadable dependencies file",
      ["dependencies", "--project", fixture.project, "--file", missingPath],
      null,
    ],
    [
      "invalid JSON",
      ["dependencies", "--project", fixture.project, "--file", invalidJsonPath],
      invalidJsonSecret,
    ],
    [
      "invalid graph contract",
      ["dependencies", "--project", fixture.project, "--file", invalidContractPath],
      invalidContractSecret,
    ],
    [
      "unknown graph field",
      ["dependencies", "--project", fixture.project, "--file", extraFieldPath],
      null,
    ],
    [
      "duplicate graph node",
      ["dependencies", "--project", fixture.project, "--file", duplicateNodePath],
      null,
    ],
    [
      "unknown edge endpoint",
      ["impact", "--project", fixture.project, "--file", unknownEndpointPath, "--changed", "B-BUILD"],
      null,
    ],
  ];
  for (const [label, args, secret] of fileCases) {
    const result = runCli(args);
    failurePayload(result, "INVALID_ARGUMENT", label);
    if (secret !== null) {
      assert.equal(result.stderr.includes(secret), false, `${label}: echoed file content`);
    }
  }

  const parsingCases = [
    ["dependencies missing file", ["dependencies", "--project", fixture.project]],
    [
      "dependencies duplicate file",
      [
        "dependencies",
        "--project",
        fixture.project,
        "--file",
        validPath,
        "--file",
        validPath,
      ],
    ],
    [
      "dependencies unknown option",
      [
        "dependencies",
        "--project",
        fixture.project,
        "--file",
        validPath,
        "--changed",
        "B-BUILD",
      ],
    ],
    [
      "dependencies positional argument",
      ["dependencies", "--project", fixture.project, "--file", validPath, "extra"],
    ],
    [
      "impact missing changed",
      ["impact", "--project", fixture.project, "--file", validPath],
    ],
    [
      "impact duplicate changed",
      [
        "impact",
        "--project",
        fixture.project,
        "--file",
        validPath,
        "--changed",
        "B-BUILD",
        "--changed",
        "D-TEST",
      ],
    ],
    [
      "impact unknown option",
      [
        "impact",
        "--project",
        fixture.project,
        "--file",
        validPath,
        "--changed",
        "B-BUILD",
        "--root",
        "SCOPE",
      ],
    ],
    [
      "impact positional argument",
      [
        "impact",
        "--project",
        fixture.project,
        "--file",
        validPath,
        "--changed",
        "B-BUILD",
        "extra",
      ],
    ],
  ];
  for (const [label, args] of parsingCases) {
    failurePayload(runCli(args), "INVALID_ARGUMENT", label);
  }

  const invalidChangedValues = [
    "",
    ",",
    ",B-BUILD",
    "B-BUILD,",
    "B-BUILD,,D-TEST",
    "B-BUILD,B-BUILD",
    " B-BUILD",
    "B-BUILD ",
    "B-BUILD, D-TEST",
    "1BAD",
    "B/BAD",
    "B-BUILD\n",
    `A${"a".repeat(80)}`,
  ];
  for (const changed of invalidChangedValues) {
    failurePayload(
      runCli([
        "impact",
        "--project",
        fixture.project,
        "--file",
        validPath,
        "--changed",
        changed,
      ]),
      "INVALID_ARGUMENT",
      `invalid changed value ${JSON.stringify(changed)}`,
    );
  }
});

test("self-cycles and longer cycles preserve DEPENDENCY_CYCLE for both commands", (t) => {
  const fixture = initializeFixture(t, "pm-dependency-cli-cycles-");
  const selfCyclePath = writeJson(
    fixture.root,
    "self cycle.json",
    graph(["B-BUILD"], [edge("B-BUILD", "B-BUILD")]),
  );
  const longerCyclePath = writeJson(
    fixture.root,
    "longer cycle.json",
    graph(
      ["E-DEPLOY", "B-BUILD", "D-TEST"],
      [
        edge("D-TEST", "E-DEPLOY"),
        edge("E-DEPLOY", "B-BUILD"),
        edge("B-BUILD", "D-TEST"),
      ],
    ),
  );

  for (const [label, file, changed] of [
    ["dependencies self-cycle", selfCyclePath, null],
    ["dependencies longer cycle", longerCyclePath, null],
    ["impact self-cycle", selfCyclePath, "B-BUILD"],
    ["impact longer cycle", longerCyclePath, "D-TEST"],
  ]) {
    const args = [
      changed === null ? "dependencies" : "impact",
      "--project",
      fixture.project,
      "--file",
      file,
    ];
    if (changed !== null) args.push("--changed", changed);
    failurePayload(runCli(args), "DEPENDENCY_CYCLE", label);
  }
});

test("all syntax and graph validation precedes store opening, and valid queries do not initialize projects", (t) => {
  const fixture = freshProject(t, "pm-dependency-cli-uninitialized-");
  const emptyPath = writeJson(fixture.root, "valid empty graph.json", graph());
  const oneNodePath = writeJson(
    fixture.root,
    "valid one node graph.json",
    graph(["A-NODE"], []),
  );
  const invalidSecret = "DO_NOT_ECHO_UNINITIALIZED_INVALID_JSON";
  const invalidPath = join(fixture.root, "invalid before open.json");
  writeFileSync(invalidPath, `{${invalidSecret}`);
  const cyclePath = writeJson(
    fixture.root,
    "cycle before open.json",
    graph(["A-NODE"], [edge("A-NODE", "A-NODE")]),
  );

  const cases = [
    [
      "invalid graph before store",
      ["dependencies", "--project", fixture.project, "--file", invalidPath],
      "INVALID_ARGUMENT",
    ],
    [
      "invalid changed before store",
      [
        "impact",
        "--project",
        fixture.project,
        "--file",
        oneNodePath,
        "--changed",
        " A-NODE",
      ],
      "INVALID_ARGUMENT",
    ],
    [
      "cycle before store",
      ["dependencies", "--project", fixture.project, "--file", cyclePath],
      "DEPENDENCY_CYCLE",
    ],
    [
      "valid dependencies on uninitialized project",
      ["dependencies", "--project", fixture.project, "--file", emptyPath],
      "NOT_INITIALIZED",
    ],
    [
      "valid impact on uninitialized project",
      [
        "impact",
        "--project",
        fixture.project,
        "--file",
        oneNodePath,
        "--changed",
        "A-NODE",
      ],
      "NOT_INITIALIZED",
    ],
  ];

  for (const [label, args, code] of cases) {
    const result = runCli(args);
    failurePayload(result, code, label);
    assert.equal(existsSync(join(fixture.project, ".pm")), false, `${label}: created .pm`);
  }
  const invalidResult = runCli([
    "dependencies",
    "--project",
    fixture.project,
    "--file",
    invalidPath,
  ]);
  failurePayload(invalidResult, "INVALID_ARGUMENT", "invalid content remains safe");
  assert.equal(invalidResult.stderr.includes(invalidSecret), false);
});

test("successful and post-open failed queries preserve closed database bytes, schema, revision, history, and states", (t) => {
  const fixture = initializeFixture(t, "pm-dependency-cli-readonly-");
  const validPath = writeJson(fixture.root, "read-only graph.json", suppliedGraph());
  const missingPath = writeJson(
    fixture.root,
    "read-only missing graph.json",
    graph(["B-BUILD", "MISSING-READONLY"], []),
  );
  const before = databaseSnapshot(fixture.project);

  const operations = [
    {
      label: "successful dependencies",
      run: () =>
        assertExactSuccess(
          runCli(["dependencies", "--project", fixture.project, "--file", validPath]),
          {
            topologicalOrder: metadata([
              "A-UPSTREAM",
              "B-BUILD",
              "C-DOCS",
              "D-TEST",
              "E-DEPLOY",
              "P-CHILD",
              "P-PARENT",
              "Z-UNRELATED",
            ]),
          },
          "read-only dependencies",
        ),
    },
    {
      label: "successful impact",
      run: () =>
        assertExactSuccess(
          runCli([
            "impact",
            "--project",
            fixture.project,
            "--file",
            validPath,
            "--changed",
            "B-BUILD",
          ]),
          {
            changedNodes: metadata(["B-BUILD"]),
            impactedNodes: metadata(["C-DOCS", "D-TEST", "E-DEPLOY"]),
          },
          "read-only impact",
        ),
    },
    {
      label: "failed dependencies after tree read",
      run: () =>
        failurePayload(
          runCli(["dependencies", "--project", fixture.project, "--file", missingPath]),
          "NOT_FOUND",
          "read-only failed dependencies",
        ),
    },
    {
      label: "failed impact after tree read",
      run: () =>
        failurePayload(
          runCli([
            "impact",
            "--project",
            fixture.project,
            "--file",
            missingPath,
            "--changed",
            "B-BUILD",
          ]),
          "NOT_FOUND",
          "read-only failed impact",
        ),
    },
  ];

  for (const operation of operations) {
    operation.run();
    assertDatabaseUnchanged(
      before,
      databaseSnapshot(fixture.project),
      operation.label,
    );
  }
});

test("help and documentation publish executable bounded dependency-query contracts", (t) => {
  const help = successPayload(runCli(["--help"]), "dependency CLI help");
  assert.equal(help.commands.dependencies, "--project ROOT --file GRAPH_JSON");
  assert.equal(
    help.commands.impact,
    "--project ROOT --file GRAPH_JSON --changed ID[,ID...]",
  );
  assert.match(
    help.examples.dependencies,
    /^node src\/project-cli\.js dependencies --project \S+ --file \S+$/,
  );
  assert.match(
    help.examples.impact,
    /^node src\/project-cli\.js impact --project \S+ --file \S+ --changed \S+$/,
  );

  const docs = readFileSync(projectDatabaseDocPath, "utf8");
  const readme = `${readFileSync(readmePath, "utf8")}\n${readFileSync(capabilitiesPath, "utf8")}`;
  for (const command of ["dependencies", "impact"]) {
    assert.match(docs, new RegExp(`node src/project-cli\\.js ${command} --project`));
  }
  assert.match(docs, /"contract": "pm\.dependency-graph"/);
  assert.match(docs, /"version": 1/);
  assert.match(docs, /"nodeIds":/);
  assert.match(docs, /"edges":/);
  assert.match(docs, /prerequisiteId → dependentId/);
  assert.match(docs, /nodeIds`最多1000项/);
  assert.match(docs, /edges`最多5000项/);
  assert.match(docs, /JavaScript字符串词法顺序/);
  assert.match(docs, /规范化ID词法排序/);
  assert.match(docs, /topologicalOrder/);
  assert.match(docs, /changedNodes/);
  assert.match(docs, /impactedNodes/);
  for (const code of [
    "INVALID_ARGUMENT",
    "DEPENDENCY_CYCLE",
    "NOT_FOUND",
    "NOT_INITIALIZED",
  ]) {
    assert.match(docs, new RegExp(code));
  }
  assert.match(docs, /不会从计划树父子关系/);
  assert.match(docs, /不写入SQLite/);
  assert.match(docs, /不提供依赖持久化\/编辑、排期、负责人、工期、预测、执行调度、真实导出或发布操作/);

  const graphBlocks = [...docs.matchAll(/```json\n([\s\S]*?)\n```/g)]
    .map((match) => match[1])
    .map((source) => JSON.parse(source));
  const documentedGraph = graphBlocks.find(
    (value) => value.contract === "pm.dependency-graph",
  );
  assert.deepEqual(Object.keys(documentedGraph), [
    "contract",
    "version",
    "nodeIds",
    "edges",
  ]);
  assert.equal(documentedGraph.contract, "pm.dependency-graph");
  assert.equal(documentedGraph.version, 1);

  const batchMatch = docs.match(/cat >"\$BATCH" <<'JSON'\n([\s\S]*?)\nJSON/);
  const graphMatch = docs.match(/cat >"\$GRAPH" <<'JSON'\n([\s\S]*?)\nJSON/);
  assert.ok(batchMatch, "documentation must contain a synthetic batch here-document");
  assert.ok(graphMatch, "documentation must contain a graph here-document");
  const documentedBatch = JSON.parse(batchMatch[1]);
  const documentedExampleGraph = JSON.parse(graphMatch[1]);
  const createdNodeIds = new Set(
    documentedBatch.changes
      .filter((change) => change.op === "node.add")
      .map((change) => change.id),
  );
  for (const nodeId of documentedExampleGraph.nodeIds) {
    assert.equal(createdNodeIds.has(nodeId), true, `documentation did not create ${nodeId}`);
  }

  const documentedDependenciesOutput = graphBlocks.find((value) =>
    Object.hasOwn(value, "topologicalOrder"),
  );
  const documentedImpactOutput = graphBlocks.find(
    (value) => Object.hasOwn(value, "changedNodes") && Object.hasOwn(value, "impactedNodes"),
  );
  assert.ok(documentedDependenciesOutput, "missing documented dependencies output");
  assert.ok(documentedImpactOutput, "missing documented impact output");

  const fixture = freshProject(t, "pm-dependency-cli-doc-example-");
  successPayload(
    runCli([
      "init",
      "--project",
      fixture.project,
      "--name",
      "Dependency demo",
      "--objective",
      "Read-only dependency queries",
    ]),
    "initialize documentation example",
  );
  const batchPath = writeJson(fixture.root, "documented batch.json", documentedBatch);
  assertExactSuccess(
    runCli(["apply", "--project", fixture.project, "--file", batchPath]),
    { revision: 2, applied: documentedBatch.changes.length },
    "apply documentation example",
  );
  const graphPath = writeJson(
    fixture.root,
    "documented dependency graph.json",
    documentedExampleGraph,
  );
  assertExactSuccess(
    runCli(["dependencies", "--project", fixture.project, "--file", graphPath]),
    documentedDependenciesOutput,
    "execute documented dependencies example",
  );
  assertExactSuccess(
    runCli([
      "impact",
      "--project",
      fixture.project,
      "--file",
      graphPath,
      "--changed",
      "BUILD",
    ]),
    documentedImpactOutput,
    "execute documented impact example",
  );

  assert.match(readme, /显式v1依赖图的只读拓扑与下游影响查询/);
  assert.match(readme, /`dependencies` \/ `impact`/);
  assert.match(readme, /不持久化、不推断父子边、不排期或预测/);
  assert.match(readme, /依赖持久化\/编辑/);
  assert.match(readme, /不保存依赖、不推断计划父子边，也不提供排期或执行决策/);
  assert.doesNotMatch(readme, /\*\*依赖图、负责人、工期、预测/);
});
