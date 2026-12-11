import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  checkBindings,
  createBinding,
} from "../src/evidence-binding.js";
import { run as runEvidenceCli } from "../src/evidence-cli.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/evidence-cli.js", import.meta.url));

function temporaryDirectory(t, prefix = "pm-evidence-binding-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function isolatedGitEnvironment(home) {
  const config = join(home, "gitconfig");
  writeFileSync(config, "", "utf8");
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: config,
  };
}

function git(repository, args, env, options = {}) {
  const result = spawnSync("git", ["-C", repository, ...args], {
    encoding: options.encoding ?? "utf8",
    env,
    input: options.input,
    timeout: 30000,
    maxBuffer: 80 * 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, Buffer.from(result.stderr ?? []).toString("utf8"));
  return typeof result.stdout === "string" ? result.stdout.trim() : result.stdout;
}

function commit(repository, env, message) {
  git(repository, ["add", "-A"], env);
  git(
    repository,
    [
      "-c",
      "user.name=Evidence Binding Test",
      "-c",
      "user.email=evidence@example.invalid",
      "commit",
      "-qm",
      message,
    ],
    env,
  );
  return git(repository, ["rev-parse", "HEAD"], env);
}

function fixture(t, prefix = "pm-evidence-repo-") {
  const root = temporaryDirectory(t, prefix);
  const home = join(root, "home");
  const project = join(root, "project 中文");
  mkdirSync(home);
  mkdirSync(project);
  const env = isolatedGitEnvironment(home);
  git(project, ["init", "-q"], env);
  writeFileSync(join(project, ".gitignore"), ".pm/\n", "utf8");
  return { root, home, project, env };
}

function initializeProject(project, nodes) {
  ProjectStore.initialize(project, {
    name: "Synthetic evidence project",
    objective: "Exercise local evidence bindings",
  });
  const store = new ProjectStore(project);
  try {
    store.apply({
      expectedRevision: 1,
      actor: "evidence-test",
      reason: "add synthetic nodes",
      changes: nodes.map((node) => ({
        op: "node.add",
        title: node.id,
        description: `${node.id} description`,
        acceptance: `${node.id} acceptance`,
        ...node,
      })),
    });
  } finally {
    store.close();
  }
}

function compareCodePoints(left, right) {
  const leftValues = Array.from(left, (value) => value.codePointAt(0));
  const rightValues = Array.from(right, (value) => value.codePointAt(0));
  const length = Math.min(leftValues.length, rightValues.length);
  for (let index = 0; index < length; index += 1) {
    if (leftValues[index] < rightValues[index]) return -1;
    if (leftValues[index] > rightValues[index]) return 1;
  }
  return leftValues.length - rightValues.length;
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  return `{${Object.keys(value)
    .sort(compareCodePoints)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function bindingInput(id, binding, text = canonicalJson(binding)) {
  return {
    op: "input.add",
    id,
    kind: "observation",
    text,
    source: "evidence-cli bind",
  };
}

function apply(project, expectedRevision, changes, reason = "store evidence bindings") {
  const store = new ProjectStore(project);
  try {
    return store.apply({
      expectedRevision,
      actor: "evidence-test",
      reason,
      changes,
    });
  } finally {
    store.close();
  }
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    env: { ...process.env, ...(options.env ?? {}) },
    timeout: 30000,
    maxBuffer: 80 * 1024 * 1024,
  });
}

function parseLine(text) {
  const value = text.trim();
  assert.notEqual(value, "");
  assert.equal(value.split("\n").length, 1);
  return JSON.parse(value);
}

function cliFailure(result, code) {
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseLine(result.stderr);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.deepEqual(Object.keys(payload.error), ["code", "message"]);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  assert.notEqual(payload.error.message, "");
  return payload;
}

test("createBinding pins committed Chinese and space paths, raw bytes, sorting, and node scope", (t) => {
  const { project, env } = fixture(t, "pm-evidence-create-");
  mkdirSync(join(project, "资料"));
  writeFileSync(join(project, "a space.txt"), "committed root\n", "utf8");
  writeFileSync(join(project, "资料", "说明.txt"), "提交内容\n", "utf8");
  writeFileSync(join(project, "资料", "run.sh"), "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(join(project, "资料", "run.sh"), 0o755);
  const head = commit(project, env, "committed files");
  initializeProject(project, [
    {
      id: "N-CREATE",
      title: "绑定标题",
      description: "绑定说明",
      acceptance: "绑定验收",
    },
  ]);

  writeFileSync(join(project, "a space.txt"), "uncommitted change\n", "utf8");
  const dbPath = projectDatabasePath(project);
  const indexPath = join(project, ".git", "index");
  const beforeDb = readFileSync(dbPath);
  const beforeIndex = readFileSync(indexPath);

  const result = createBinding(project, {
    nodeId: "N-CREATE",
    paths: ["资料/说明.txt", "资料/run.sh", "a space.txt"],
  });
  assert.deepEqual(Object.keys(result), ["revision", "binding"]);
  assert.equal(result.revision, 2);
  assert.deepEqual(Object.keys(result.binding), [
    "contract",
    "version",
    "projectId",
    "nodeId",
    "nodeSha256",
    "commit",
    "files",
  ]);
  assert.equal(result.binding.contract, "pm.evidence-binding");
  assert.equal(result.binding.version, 1);
  assert.equal(result.binding.nodeId, "N-CREATE");
  assert.equal(result.binding.commit, head);
  assert.deepEqual(
    result.binding.files.map(({ path }) => path),
    ["a space.txt", "资料/run.sh", "资料/说明.txt"],
  );
  assert.deepEqual(result.binding.files[0], {
    path: "a space.txt",
    bytes: Buffer.byteLength("committed root\n"),
    sha256: digest(Buffer.from("committed root\n")),
  });
  assert.deepEqual(result.binding.files[1], {
    path: "资料/run.sh",
    bytes: Buffer.byteLength("#!/bin/sh\nexit 0\n"),
    sha256: digest(Buffer.from("#!/bin/sh\nexit 0\n")),
  });
  assert.equal(
    result.binding.nodeSha256,
    digest(
      Buffer.from(
        canonicalJson({
          acceptance: "绑定验收",
          description: "绑定说明",
          title: "绑定标题",
        }),
      ),
    ),
  );
  assert.deepEqual(readFileSync(dbPath), beforeDb);
  assert.deepEqual(readFileSync(indexPath), beforeIndex);
});

test("CLI bind writes an unapplied 0600 batch with canonical binding text and exact summary", (t) => {
  const { root, project, env } = fixture(t, "pm-evidence-cli-bind-");
  writeFileSync(join(project, "proof.txt"), "proof\n", "utf8");
  const head = commit(project, env, "proof");
  initializeProject(project, [{ id: "N-CLI" }]);
  const out = join(root, "binding batch.json");

  const result = runCli([
    "bind",
    "--project",
    project,
    "--node",
    "N-CLI",
    "--file",
    "proof.txt",
    "--input-id",
    "O-CLI-BIND",
    "--out",
    out,
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(parseLine(result.stdout), {
    out: resolve(out),
    nodeId: "N-CLI",
    commit: head,
    files: 1,
    inputId: "O-CLI-BIND",
    expectedRevision: 2,
  });
  assertPosixMode(statSync(out).mode, 0o600);
  const batch = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(batch, {
    expectedRevision: 2,
    actor: "evidence-cli",
    reason: "bind evidence for N-CLI",
    changes: [
      {
        op: "input.add",
        id: "O-CLI-BIND",
        kind: "observation",
        text: batch.changes[0].text,
        source: "evidence-cli bind",
      },
    ],
  });
  const parsedBinding = JSON.parse(batch.changes[0].text);
  assert.equal(batch.changes[0].text, canonicalJson(parsedBinding));
  const store = new ProjectStore(project);
  try {
    assert.equal(store.info().revision, 2);
    assert.throws(() => store.input("O-CLI-BIND"), expectCode("NOT_FOUND"));
    store.apply(batch);
  } finally {
    store.close();
  }
  assert.equal(checkBindings(project, {}).nodes[0].status, "current");
});

test("checkBindings reports every status and reason, latest bindings, ignored inputs, and sorted nodes", (t) => {
  const { project, env } = fixture(t, "pm-evidence-check-");
  for (const name of [
    "current.txt",
    "changed.txt",
    "missing.txt",
    "node.txt",
    "diverge.txt",
    "invalid.txt",
    "commit.txt",
  ]) {
    writeFileSync(join(project, name), `${name} base\n`, "utf8");
  }
  const base = commit(project, env, "base evidence");
  initializeProject(project, [
    { id: "N-CURRENT" },
    { id: "N-FILE-CHANGED" },
    { id: "N-FILE-MISSING" },
    { id: "N-NODE-CHANGED" },
    { id: "N-NOT-IN-REF" },
    { id: "N-INVALID-FILE" },
    { id: "N-INVALID-COMMIT" },
    {
      id: "N-UNBOUND",
      state: "done",
      evidence: "synthetic completion evidence",
    },
  ]);

  const bindings = {
    current: createBinding(project, {
      nodeId: "N-CURRENT",
      commit: base,
      paths: ["current.txt"],
    }).binding,
    changed: createBinding(project, {
      nodeId: "N-FILE-CHANGED",
      commit: base,
      paths: ["changed.txt"],
    }).binding,
    missing: createBinding(project, {
      nodeId: "N-FILE-MISSING",
      commit: base,
      paths: ["missing.txt"],
    }).binding,
    node: createBinding(project, {
      nodeId: "N-NODE-CHANGED",
      commit: base,
      paths: ["node.txt"],
    }).binding,
    invalidFile: createBinding(project, {
      nodeId: "N-INVALID-FILE",
      commit: base,
      paths: ["invalid.txt"],
    }).binding,
    invalidCommit: createBinding(project, {
      nodeId: "N-INVALID-COMMIT",
      commit: base,
      paths: ["commit.txt"],
    }).binding,
  };
  const baseTree = git(project, ["rev-parse", `${base}^{tree}`], env);
  const unrelated = git(
    project,
    [
      "-c",
      "user.name=Evidence Binding Test",
      "-c",
      "user.email=evidence@example.invalid",
      "commit-tree",
      baseTree,
      "-m",
      "unrelated evidence commit",
    ],
    env,
  );
  bindings.diverge = createBinding(project, {
    nodeId: "N-NOT-IN-REF",
    commit: unrelated,
    paths: ["diverge.txt"],
  }).binding;

  const badFile = structuredClone(bindings.invalidFile);
  badFile.files[0].sha256 = "0".repeat(64);
  const badCommit = structuredClone(bindings.invalidCommit);
  badCommit.commit = "0".repeat(40);
  apply(project, 2, [
    bindingInput("O-CURRENT-OLD", bindings.current),
    bindingInput("O-CURRENT-NEW", bindings.current),
    bindingInput("O-FILE-CHANGED", bindings.changed),
    bindingInput("O-FILE-MISSING", bindings.missing),
    bindingInput("O-NODE-CHANGED", bindings.node),
    bindingInput("O-NOT-IN-REF", bindings.diverge),
    bindingInput("O-INVALID-FILE", badFile),
    bindingInput("O-INVALID-COMMIT", badCommit),
    bindingInput("O-IGNORED", bindings.current, JSON.stringify(bindings.current, null, 2)),
  ]);
  apply(
    project,
    3,
    [
      {
        op: "node.update",
        id: "N-NODE-CHANGED",
        patch: { title: "changed task title" },
      },
    ],
    "change the task definition",
  );

  writeFileSync(join(project, "changed.txt"), "changed in ref\n", "utf8");
  unlinkSync(join(project, "missing.txt"));
  const head = commit(project, env, "change reference files");

  const dbPath = projectDatabasePath(project);
  const indexPath = join(project, ".git", "index");
  const beforeDb = readFileSync(dbPath);
  const beforeIndex = readFileSync(indexPath);
  const result = checkBindings(project, {});
  assert.equal(result.ref, "HEAD");
  assert.equal(result.refCommit, head);
  assert.deepEqual(result.counts, {
    current: 1,
    changed: 4,
    invalid: 2,
    unbound: 1,
  });
  assert.deepEqual(result.ignoredInputs, ["O-IGNORED"]);
  assert.deepEqual(
    result.nodes.map(({ id }) => id),
    [
      "N-CURRENT",
      "N-FILE-CHANGED",
      "N-FILE-MISSING",
      "N-INVALID-COMMIT",
      "N-INVALID-FILE",
      "N-NODE-CHANGED",
      "N-NOT-IN-REF",
      "N-UNBOUND",
    ],
  );
  const byId = new Map(result.nodes.map((node) => [node.id, node]));
  assert.deepEqual(byId.get("N-CURRENT"), {
    id: "N-CURRENT",
    state: "planned",
    status: "current",
    inputId: "O-CURRENT-NEW",
    commit: base,
    reasons: [],
  });
  assert.deepEqual(byId.get("N-FILE-CHANGED").reasons, [
    "FILE_CHANGED:changed.txt",
  ]);
  assert.deepEqual(byId.get("N-FILE-MISSING").reasons, [
    "FILE_MISSING:missing.txt",
  ]);
  assert.deepEqual(byId.get("N-NODE-CHANGED").reasons, ["NODE_CHANGED"]);
  assert.deepEqual(byId.get("N-NOT-IN-REF").reasons, ["COMMIT_NOT_IN_REF"]);
  assert.deepEqual(byId.get("N-INVALID-FILE").reasons, [
    "BOUND_FILE_MISMATCH:invalid.txt",
  ]);
  assert.deepEqual(byId.get("N-INVALID-COMMIT").reasons, ["COMMIT_MISSING"]);
  assert.deepEqual(byId.get("N-UNBOUND"), {
    id: "N-UNBOUND",
    state: "done",
    status: "unbound",
    inputId: null,
    commit: null,
    reasons: [],
  });
  assert.deepEqual(readFileSync(dbPath), beforeDb);
  assert.deepEqual(readFileSync(indexPath), beforeIndex);

  const scoped = checkBindings(project, { nodeId: "N-UNBOUND", ref: head });
  assert.equal(scoped.ref, head);
  assert.equal(scoped.refCommit, head);
  assert.deepEqual(scoped.counts, {
    current: 0,
    changed: 0,
    invalid: 0,
    unbound: 1,
  });
  assert.deepEqual(scoped.nodes.map(({ id }) => id), ["N-UNBOUND"]);
});

test("scoped check ignores a canonical binding for a nonexistent unrelated node", (t) => {
  const { project, env } = fixture(t, "pm-evidence-orphan-binding-");
  writeFileSync(join(project, "proof.txt"), "proof\n", "utf8");
  commit(project, env, "proof");
  initializeProject(project, [{ id: "N-SCOPED" }]);

  const made = createBinding(project, {
    nodeId: "N-SCOPED",
    paths: ["proof.txt"],
  });
  apply(project, made.revision, [
    bindingInput("O-SCOPED", made.binding),
    bindingInput("O-ORPHAN", { ...made.binding, nodeId: "N-ABSENT" }),
  ]);

  const result = checkBindings(project, { nodeId: "N-SCOPED" });
  assert.deepEqual(result.counts, {
    current: 1,
    changed: 0,
    invalid: 0,
    unbound: 0,
  });
  assert.deepEqual(result.nodes, [
    {
      id: "N-SCOPED",
      state: "planned",
      status: "current",
      inputId: "O-SCOPED",
      commit: made.binding.commit,
      reasons: [],
    },
  ]);
  assert.deepEqual(result.ignoredInputs, ["O-ORPHAN"]);
});

test("check isolates a failed subtree lookup from other bindings in the same commit", (t) => {
  const { project, env } = fixture(t, "pm-evidence-subtree-isolation-");
  mkdirSync(join(project, "broken"));
  writeFileSync(join(project, "broken", "proof.txt"), "broken\n", "utf8");
  writeFileSync(join(project, "healthy.txt"), "healthy\n", "utf8");
  const head = commit(project, env, "subtree isolation");
  const subtree = git(project, ["rev-parse", `${head}:broken`], env);
  initializeProject(project, [{ id: "A" }, { id: "Z" }]);

  const broken = createBinding(project, {
    nodeId: "A",
    commit: head,
    paths: ["broken/proof.txt"],
  });
  const healthy = createBinding(project, {
    nodeId: "Z",
    commit: head,
    paths: ["healthy.txt"],
  });
  apply(project, broken.revision, [
    bindingInput("O-BROKEN", broken.binding),
    bindingInput("O-HEALTHY", healthy.binding),
  ]);
  unlinkSync(join(project, ".git", "objects", subtree.slice(0, 2), subtree.slice(2)));

  const scoped = checkBindings(project, { nodeId: "Z" }).nodes[0];
  assert.equal(scoped.status, "current");
  assert.deepEqual(scoped.reasons, []);

  const full = checkBindings(project, {}).nodes.find(({ id }) => id === "Z");
  assert.equal(full.status, "current");
  assert.deepEqual(full.reasons, []);
});

test("check reports an unavailable bound blob as an invalid file mismatch", (t) => {
  const { project, env } = fixture(t, "pm-evidence-missing-bound-blob-");
  writeFileSync(join(project, "proof.txt"), "proof\n", "utf8");
  const head = commit(project, env, "proof");
  const blob = git(project, ["rev-parse", `${head}:proof.txt`], env);
  initializeProject(project, [{ id: "N-MISSING-BLOB" }]);

  const made = createBinding(project, {
    nodeId: "N-MISSING-BLOB",
    commit: head,
    paths: ["proof.txt"],
  });
  apply(project, made.revision, [bindingInput("O-MISSING-BLOB", made.binding)]);
  unlinkSync(join(project, ".git", "objects", blob.slice(0, 2), blob.slice(2)));

  const result = checkBindings(project, { nodeId: "N-MISSING-BLOB" });
  assert.deepEqual(result.counts, {
    current: 0,
    changed: 0,
    invalid: 1,
    unbound: 0,
  });
  assert.deepEqual(result.nodes, [
    {
      id: "N-MISSING-BLOB",
      state: "planned",
      status: "invalid",
      inputId: "O-MISSING-BLOB",
      commit: head,
      reasons: ["BOUND_FILE_MISMATCH:proof.txt"],
    },
  ]);
});

test("API rejects invalid paths, refs, types, repositories, nodes, and project state with contracted codes", (t) => {
  const { root, project, env } = fixture(t, "pm-evidence-errors-");
  mkdirSync(join(project, "directory"));
  writeFileSync(join(project, "directory", "child.txt"), "child", "utf8");
  writeFileSync(join(project, "file.txt"), "file", "utf8");
  if (process.platform !== "win32") symlinkSync("file.txt", join(project, "link.txt"));
  commit(project, env, "error fixtures");
  initializeProject(project, [{ id: "N-ERROR" }]);

  for (const paths of [
    [],
    [""],
    ["/absolute"],
    ["C:/absolute"],
    ["a//b"],
    ["a/./b"],
    ["a/../b"],
    ["a\\b"],
    ["lone-\ud800.txt"],
    [".git/config"],
    ["x/.PM/y"],
    ["file.txt", "file.txt"],
    new Array(201).fill("file.txt"),
  ]) {
    assert.throws(
      () => createBinding(project, { nodeId: "N-ERROR", paths }),
      expectCode("INVALID_ARGUMENT"),
    );
  }
  for (const paths of [["missing.txt"], ["directory"]]) {
    assert.throws(
      () => createBinding(project, { nodeId: "N-ERROR", paths }),
      expectCode("INVALID_ARGUMENT"),
    );
  }
  if (process.platform !== "win32") {
    assert.throws(
      () => createBinding(project, { nodeId: "N-ERROR", paths: ["link.txt"] }),
      expectCode("INVALID_ARGUMENT"),
    );
  }
  assert.throws(
    () => createBinding(project, { nodeId: "N-MISSING", paths: ["file.txt"] }),
    expectCode("NOT_FOUND"),
  );
  assert.throws(
    () =>
      createBinding(project, {
        nodeId: "N-ERROR",
        commit: "missing-revision",
        paths: ["file.txt"],
      }),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.throws(
    () => checkBindings(project, { nodeId: "N-MISSING" }),
    expectCode("NOT_FOUND"),
  );
  assert.throws(
    () => checkBindings(project, { ref: "missing-revision" }),
    expectCode("INVALID_ARGUMENT"),
  );

  const nonGit = join(root, "non-git");
  mkdirSync(nonGit);
  ProjectStore.initialize(nonGit, { name: "No Git", objective: "Reject it" });
  assert.throws(
    () => checkBindings(nonGit, {}),
    expectCode("NOT_A_REPOSITORY"),
  );

  const uninitialized = join(root, "uninitialized");
  mkdirSync(uninitialized);
  assert.throws(
    () => checkBindings(uninitialized, {}),
    expectCode("NOT_INITIALIZED"),
  );
  assert.equal(existsSync(join(uninitialized, ".pm")), false);
});

test("CLI help, argument failures, conflicts, output exclusivity, and changed results use the required exit behavior", (t) => {
  for (const args of [["--help"], ["help"], ["bind", "--help"], ["check", "--help"]]) {
    const result = runCli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(parseLine(result.stdout), {
      usage: "node src/evidence-cli.js <command> [options]",
      commands: {
        bind: "bind --project ROOT --node ID --file PATH [--file PATH]... [--commit REV] --input-id ID --out FILE",
        check: "check --project ROOT [--node ID] [--ref REF]",
      },
    });
  }

  const { root, project, env } = fixture(t, "pm-evidence-cli-errors-");
  writeFileSync(join(project, "proof.txt"), "old\n", "utf8");
  const base = commit(project, env, "old proof");
  initializeProject(project, [{ id: "N-CLI-ERROR" }]);
  const made = createBinding(project, {
    nodeId: "N-CLI-ERROR",
    commit: base,
    paths: ["proof.txt"],
  });
  apply(project, made.revision, [bindingInput("O-EXISTS", made.binding)]);

  const existingOut = join(root, "existing.json");
  writeFileSync(existingOut, "keep", "utf8");
  cliFailure(
    runCli([
      "bind",
      "--project",
      project,
      "--node",
      "N-CLI-ERROR",
      "--file",
      "proof.txt",
      "--input-id",
      "O-NEW",
      "--out",
      existingOut,
    ]),
    "OUTPUT_EXISTS",
  );
  assert.equal(readFileSync(existingOut, "utf8"), "keep");

  const conflictOut = join(root, "conflict.json");
  cliFailure(
    runCli([
      "bind",
      "--project",
      project,
      "--node",
      "N-CLI-ERROR",
      "--file",
      "proof.txt",
      "--input-id",
      "O-EXISTS",
      "--out",
      conflictOut,
    ]),
    "CONFLICT",
  );
  assert.equal(existsSync(conflictOut), false);

  for (const args of [
    [],
    ["unknown"],
    ["bind", "--project", project],
    ["check", "--project", project, "--node", "bad id"],
    ["check", "--project", project, "--ref", "--all"],
    ["check", "--project", project, "--ref", "HEAD", "--ref", "HEAD"],
  ]) {
    cliFailure(runCli(args), "INVALID_ARGUMENT");
  }

  writeFileSync(join(project, "proof.txt"), "new\n", "utf8");
  commit(project, env, "new proof");
  const changed = runCli(["check", "--project", project]);
  assert.equal(changed.status, 0, changed.stderr);
  assert.equal(changed.stderr, "");
  const payload = parseLine(changed.stdout);
  assert.equal(payload.counts.changed, 1);
  assert.deepEqual(payload.nodes[0].reasons, ["FILE_CHANGED:proof.txt"]);
});

test("checkBindings ignores Git replacement objects when comparing committed bytes", (t) => {
  const { project, env } = fixture(t, "pm-evidence-replacements-");
  writeFileSync(join(project, "proof.txt"), "old\n", "utf8");
  const original = commit(project, env, "original proof");
  const oldBlob = git(project, ["rev-parse", `${original}:proof.txt`], env);
  initializeProject(project, [{ id: "N-REPLACE" }]);
  const made = createBinding(project, {
    nodeId: "N-REPLACE",
    commit: original,
    paths: ["proof.txt"],
  });
  apply(project, made.revision, [bindingInput("O-REPLACE", made.binding)]);

  writeFileSync(join(project, "proof.txt"), "new\n", "utf8");
  commit(project, env, "changed proof");
  const newBlob = git(project, ["rev-parse", "HEAD:proof.txt"], env);
  git(project, ["replace", newBlob, oldBlob], env);
  assert.equal(git(project, ["show", "HEAD:proof.txt"], env), "old");
  assert.equal(
    git(project, ["--no-replace-objects", "show", "HEAD:proof.txt"], env),
    "new",
  );

  const result = checkBindings(project, { nodeId: "N-REPLACE" });
  assert.equal(result.nodes[0].status, "changed");
  assert.deepEqual(result.nodes[0].reasons, ["FILE_CHANGED:proof.txt"]);
});

test("CLI bind does not chmod a substituted path after closing its output descriptor", async (t) => {
  const { root, project, env } = fixture(t, "pm-evidence-output-race-");
  writeFileSync(join(project, "proof.txt"), "proof\n", "utf8");
  commit(project, env, "proof");
  initializeProject(project, [{ id: "N-OUTPUT-RACE" }]);
  const out = join(root, "batch.json");
  const victim = join(root, "unrelated.txt");
  writeFileSync(victim, "unrelated", "utf8");
  chmodSync(victim, 0o644);

  const originalOpen = fs.openSync;
  const originalClose = fs.closeSync;
  let outputDescriptor;
  let result;
  try {
    fs.openSync = (path, ...args) => {
      const descriptor = originalOpen(path, ...args);
      if (path === out) outputDescriptor = descriptor;
      return descriptor;
    };
    fs.closeSync = (descriptor) => {
      originalClose(descriptor);
      if (descriptor === outputDescriptor) {
        outputDescriptor = undefined;
        fs.unlinkSync(out);
        fs.symlinkSync(victim, out);
      }
    };
    syncBuiltinESMExports();
    result = await runEvidenceCli([
      "bind",
      "--project",
      project,
      "--node",
      "N-OUTPUT-RACE",
      "--file",
      "proof.txt",
      "--input-id",
      "O-OUTPUT-RACE",
      "--out",
      out,
    ]);
  } finally {
    fs.openSync = originalOpen;
    fs.closeSync = originalClose;
    syncBuiltinESMExports();
  }

  assert.equal(result.files, 1);
  assert.equal(lstatSync(out).isSymbolicLink(), true);
  assertPosixMode(statSync(victim).mode, 0o644);
});

test("CLI bind preserves another writer's replacement after output cleanup fails", async (t) => {
  const { root, project, env } = fixture(t, "pm-evidence-cleanup-race-");
  writeFileSync(join(project, "proof.txt"), "proof\n", "utf8");
  commit(project, env, "proof");
  initializeProject(project, [{ id: "N-CLEANUP-RACE" }]);
  const out = join(root, "batch.json");
  const failed = `${out}.failed`;

  const originalFchmod = fs.fchmodSync;
  try {
    fs.fchmodSync = () => {
      fs.renameSync(out, failed);
      fs.writeFileSync(out, "other writer", { flag: "wx" });
      throw Object.assign(new Error("injected storage failure"), { code: "EIO" });
    };
    syncBuiltinESMExports();
    await assert.rejects(
      () => runEvidenceCli([
        "bind",
        "--project",
        project,
        "--node",
        "N-CLEANUP-RACE",
        "--file",
        "proof.txt",
        "--input-id",
        "O-CLEANUP-RACE",
        "--out",
        out,
      ]),
      expectCode("INVALID_ARGUMENT"),
    );
  } finally {
    fs.fchmodSync = originalFchmod;
    syncBuiltinESMExports();
  }

  assert.equal(existsSync(out), true);
  assert.equal(readFileSync(out, "utf8"), "other writer");
  assert.equal(existsSync(failed), true);
});

test("CLI bind accepts a valid file path beginning with two hyphens", (t) => {
  const { root, project, env } = fixture(t, "pm-evidence-double-dash-");
  writeFileSync(join(project, "--proof.txt"), "proof\n", "utf8");
  commit(project, env, "double-dash proof");
  initializeProject(project, [{ id: "N-DOUBLE-DASH" }]);
  const out = join(root, "batch.json");

  const result = runCli([
    "bind",
    "--project",
    project,
    "--node",
    "N-DOUBLE-DASH",
    "--file",
    "--proof.txt",
    "--input-id",
    "O-DOUBLE-DASH",
    "--out",
    out,
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(parseLine(result.stdout).files, 1);
  const batch = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(JSON.parse(batch.changes[0].text).files[0].path, "--proof.txt");
});
