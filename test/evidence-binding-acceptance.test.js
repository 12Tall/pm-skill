import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ProjectStore } from "../src/project-store.js";

const POSIX_GIT_FIXTURE_SKIP = process.platform === "win32" ? "fake git fixture is a POSIX shell script" : false;

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const evidenceModuleUrl = new URL("../src/evidence-binding.js", import.meta.url);
const evidenceCliPath = fileURLToPath(
  new URL("../src/evidence-cli.js", import.meta.url),
);
const SOURCE = "evidence-cli bind";
const MIB = 1024 * 1024;

function temporaryDirectory(t, prefix = "pm-evidence-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function isolatedGitEnvironment(home, extra = {}) {
  const globalConfig = join(home, "gitconfig");
  if (!existsSync(globalConfig)) writeFileSync(globalConfig, "");
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
    LC_ALL: "C",
    LANG: "C",
    ...extra,
  };
}

function runGit(fixture, args, options = {}) {
  const result = spawnSync("git", ["-C", fixture.repo, ...args], {
    env: { ...fixture.gitEnv, ...(options.env ?? {}) },
    encoding: options.binary ? null : "utf8",
    input: options.input,
    timeout: options.timeout ?? 60_000,
    maxBuffer: options.maxBuffer ?? 384 * MIB,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(
    result.status,
    options.status ?? 0,
    options.binary ? result.stderr?.toString("utf8") : result.stderr,
  );
  return result;
}

function initializeRepository(t, name = "synthetic evidence project 中文") {
  const root = temporaryDirectory(t);
  const home = join(root, "home");
  const repo = join(root, name);
  mkdirSync(home);
  mkdirSync(repo);
  const fixture = {
    root,
    home,
    repo,
    gitEnv: isolatedGitEnvironment(home),
    commitNumber: 0,
    auxiliaryNumber: 0,
  };
  runGit(fixture, ["init", "-q"]);
  runGit(fixture, ["config", "user.name", "Synthetic evidence tester"]);
  runGit(fixture, ["config", "user.email", "evidence@example.invalid"]);
  runGit(fixture, ["config", "core.quotepath", "true"]);
  writeFileSync(join(repo, ".gitignore"), ".pm/\n");
  const project = ProjectStore.initialize(repo, {
    name: "Synthetic evidence project",
    objective: "Exercise only the frozen T-057 evidence-binding contract",
  });
  return { ...fixture, project };
}

function initializeUnmanagedRepository(t, name = "uninitialized evidence repo") {
  const root = temporaryDirectory(t, "pm-evidence-uninitialized-");
  const home = join(root, "home");
  const repo = join(root, name);
  mkdirSync(home);
  mkdirSync(repo);
  const fixture = {
    root,
    home,
    repo,
    gitEnv: isolatedGitEnvironment(home),
    commitNumber: 0,
    auxiliaryNumber: 0,
  };
  runGit(fixture, ["init", "-q"]);
  runGit(fixture, ["config", "user.name", "Synthetic evidence tester"]);
  runGit(fixture, ["config", "user.email", "evidence@example.invalid"]);
  writeFileSync(join(repo, "tracked.txt"), "tracked\n");
  fixture.commit = commitAll(fixture, "unmanaged repository commit");
  return fixture;
}

function writeRepoFile(fixture, path, value, mode = null) {
  const target = join(fixture.repo, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, value);
  if (mode !== null) chmodSync(target, mode);
  return target;
}

function commitAll(fixture, message) {
  fixture.commitNumber += 1;
  runGit(fixture, ["add", "-A"]);
  const day = String(fixture.commitNumber).padStart(2, "0");
  runGit(fixture, ["commit", "-q", "-m", message], {
    env: {
      GIT_AUTHOR_DATE: `2004-01-${day}T00:00:00Z`,
      GIT_COMMITTER_DATE: `2004-01-${day}T00:00:00Z`,
    },
  });
  return runGit(fixture, ["rev-parse", "HEAD"]).stdout.trim();
}

function commitIndex(fixture, message) {
  fixture.commitNumber += 1;
  const day = String(fixture.commitNumber).padStart(2, "0");
  runGit(fixture, ["commit", "-q", "-m", message], {
    env: {
      GIT_AUTHOR_DATE: `2004-01-${day}T00:00:00Z`,
      GIT_COMMITTER_DATE: `2004-01-${day}T00:00:00Z`,
    },
  });
  return runGit(fixture, ["rev-parse", "HEAD"]).stdout.trim();
}

function commitTree(fixture, tree, parent, message) {
  fixture.auxiliaryNumber += 1;
  const minute = String(fixture.auxiliaryNumber).padStart(2, "0");
  return runGit(
    fixture,
    ["commit-tree", tree, "-p", parent, "-m", message],
    {
      env: {
        GIT_AUTHOR_DATE: `2005-02-01T00:${minute}:00Z`,
        GIT_COMMITTER_DATE: `2005-02-01T00:${minute}:00Z`,
      },
    },
  ).stdout.trim();
}

function commitWithEntries(fixture, baseCommit, entries, message) {
  fixture.auxiliaryNumber += 1;
  const indexPath = join(fixture.root, `synthetic-index-${fixture.auxiliaryNumber}`);
  const env = { GIT_INDEX_FILE: indexPath };
  try {
    runGit(fixture, ["read-tree", baseCommit], { env });
    const input = entries
      .map(({ mode = "100644", object, path }) => `${mode} ${object}\t${path}\n`)
      .join("");
    runGit(fixture, ["update-index", "--index-info"], { env, input });
    const tree = runGit(fixture, ["write-tree"], { env }).stdout.trim();
    return commitTree(fixture, tree, baseCommit, message);
  } finally {
    rmSync(indexPath, { force: true });
  }
}

function applyNext(store, changes, reason = "synthetic T-057 setup") {
  return store.apply({
    expectedRevision: store.info().revision,
    actor: "independent-evidence-tester",
    reason,
    changes,
  });
}

function nodeSpec(id, overrides = {}) {
  return {
    id,
    parentId: null,
    title: `Synthetic task ${id}`,
    description: `Synthetic description ${id}`,
    category: "verification",
    state: "planned",
    acceptance: `Synthetic acceptance ${id}`,
    evidence: "",
    inputId: null,
    questionIds: [],
    ...overrides,
  };
}

function nodeAdd(spec) {
  return {
    op: "node.add",
    id: spec.id,
    parentId: spec.parentId,
    title: spec.title,
    description: spec.description,
    category: spec.category,
    state: spec.state,
    acceptance: spec.acceptance,
    evidence: spec.evidence,
    inputId: spec.inputId,
    questionIds: [...spec.questionIds],
  };
}

function compareCodepoints(left, right) {
  const leftPoints = Array.from(left, (character) => character.codePointAt(0));
  const rightPoints = Array.from(right, (character) => character.codePointAt(0));
  const length = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < length; index += 1) {
    if (leftPoints[index] < rightPoints[index]) return -1;
    if (leftPoints[index] > rightPoints[index]) return 1;
  }
  return leftPoints.length - rightPoints.length;
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort(compareCodepoints)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function nodeSha256(spec) {
  return sha256(
    Buffer.from(
      canonicalJson({
        acceptance: spec.acceptance,
        description: spec.description,
        title: spec.title,
      }),
      "utf8",
    ),
  );
}

function fileRecord(path, bytes) {
  const value = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return { path, bytes: value.byteLength, sha256: sha256(value) };
}

function bindingFor(projectId, spec, commit, files, overrides = {}) {
  return {
    contract: "pm.evidence-binding",
    version: 1,
    projectId,
    nodeId: spec.id,
    nodeSha256: nodeSha256(spec),
    commit,
    files: [...files].sort((left, right) => compareCodepoints(left.path, right.path)),
    ...overrides,
  };
}

function bindingInput(id, binding, overrides = {}) {
  return {
    op: "input.add",
    id,
    kind: "observation",
    text: canonicalJson(binding),
    source: SOURCE,
    ...overrides,
  };
}

function exactKeys(value, expected, label = "value") {
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label}: unexpected or missing fields`,
  );
}

function captureTree(root) {
  const captured = [];
  const visit = (directory) => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      compareCodepoints(left.name, right.name),
    );
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const name = relative(root, path).split("\\").join("/");
      const stat = lstatSync(path);
      if (entry.isDirectory()) {
        captured.push([name, "directory", stat.mode & 0o777]);
        visit(path);
      } else if (entry.isSymbolicLink()) {
        captured.push([name, "symlink", readlinkSync(path), stat.mode & 0o777]);
      } else if (entry.isFile()) {
        captured.push([
          name,
          "file",
          stat.mode & 0o777,
          sha256(readFileSync(path)),
        ]);
      } else {
        captured.push([name, "other", stat.mode]);
      }
    }
  };
  visit(root);
  return captured;
}

async function evidenceExports() {
  const module = await import(evidenceModuleUrl.href);
  assert.equal(typeof module.createBinding, "function", "createBinding export");
  assert.equal(typeof module.checkBindings, "function", "checkBindings export");
  return module;
}

function runEvidenceCli(args, options = {}) {
  return spawnSync(
    process.execPath,
    [...(options.nodeArgs ?? []), evidenceCliPath, ...args],
    {
      cwd: options.cwd ?? repositoryRoot,
      env: { ...process.env, ...(options.env ?? {}) },
      encoding: "utf8",
      timeout: options.timeout ?? 60_000,
      maxBuffer: options.maxBuffer ?? 384 * MIB,
    },
  );
}

function parseSingleJsonLine(text, label) {
  assert.equal(typeof text, "string", `${label}: output must be text`);
  assert.equal(text.endsWith("\n"), true, `${label}: missing final newline`);
  const line = text.slice(0, -1);
  assert.notEqual(line, "", `${label}: empty line`);
  assert.equal(line.includes("\n"), false, `${label}: more than one line`);
  assert.equal(line.includes("\r"), false, `${label}: CR is not allowed`);
  return JSON.parse(line);
}

function assertCliSuccess(result, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  return parseSingleJsonLine(result.stdout, `${label} stdout`);
}

function assertCliFailure(result, code, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 1, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = parseSingleJsonLine(result.stderr, `${label} stderr`);
  exactKeys(payload, ["error"], label);
  exactKeys(payload.error, ["code", "message"], `${label}.error`);
  assert.equal(payload.error.code, code, `${label}: error code`);
  assert.equal(typeof payload.error.message, "string", `${label}: message type`);
  assert.notEqual(payload.error.message.length, 0, `${label}: empty message`);
  return payload;
}

async function expectCode(operation, code) {
  try {
    await operation();
  } catch (error) {
    assert.equal(error?.code, code, error?.stack ?? String(error));
    return error;
  }
  assert.fail(`expected ${code}`);
}

function writeSparseFile(path, size) {
  const descriptor = openSync(path, "w");
  try {
    ftruncateSync(descriptor, size);
  } finally {
    closeSync(descriptor);
  }
}

function findExecutable(name) {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (directory.length === 0) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Continue searching PATH.
    }
  }
  throw new Error(`${name} was not found on PATH`);
}

async function makeCheckFixture(t) {
  const fixture = initializeRepository(t, "check evidence 中文 project");
  const branchBytes = Buffer.from("same on both branches\n");
  const stableBytes = Buffer.from("stable 中文 bytes\n");
  const changedOldBytes = Buffer.from("old changed bytes\n");
  const changedNewBytes = Buffer.from("new changed bytes\n");
  const missingBytes = Buffer.from("present only in bound commit\n");

  writeRepoFile(fixture, "branch same.txt", branchBytes);
  const rootCommit = commitAll(fixture, "root evidence commit");
  const rootTree = runGit(fixture, ["rev-parse", `${rootCommit}^{tree}`]).stdout.trim();
  const divergentCommit = commitTree(
    fixture,
    rootTree,
    rootCommit,
    "divergent commit with the same tree",
  );

  writeRepoFile(fixture, "stable 中文.txt", stableBytes);
  writeRepoFile(fixture, "changed file.txt", changedOldBytes);
  writeRepoFile(fixture, "missing file.txt", missingBytes);
  const boundCommit = commitAll(fixture, "bound evidence commit");

  writeRepoFile(fixture, "changed file.txt", changedNewBytes);
  unlinkSync(join(fixture.repo, "missing file.txt"));
  const headCommit = commitAll(fixture, "reference evidence commit");

  const specs = {
    commitMissing: nodeSpec("N-COMMIT-MISSING"),
    current: nodeSpec("N-CURRENT"),
    fileChanged: nodeSpec("N-FILE-CHANGED"),
    fileMissing: nodeSpec("N-FILE-MISSING"),
    invalidMismatch: nodeSpec("N-INVALID-MISMATCH"),
    multi: nodeSpec("N-MULTI"),
    nodeChanged: nodeSpec("N-NODE-CHANGED"),
    notInRef: nodeSpec("N-NOT-IN-REF"),
    parent: nodeSpec("N-PARENT", {
      state: "done",
      evidence: "synthetic parent evidence",
    }),
    parentChild: nodeSpec("N-PARENT-CHILD", {
      parentId: "N-PARENT",
      state: "done",
      evidence: "synthetic child evidence",
    }),
    select: nodeSpec("N-SELECT"),
    stateOnly: nodeSpec("N-STATE-ONLY"),
    unboundDone: nodeSpec("N-UNBOUND-DONE", {
      state: "done",
      evidence: "synthetic unbound evidence",
    }),
    unboundPlanned: nodeSpec("N-UNBOUND-PLANNED"),
  };

  const stable = fileRecord("stable 中文.txt", stableBytes);
  const changedOld = fileRecord("changed file.txt", changedOldBytes);
  const missing = fileRecord("missing file.txt", missingBytes);
  const branch = fileRecord("branch same.txt", branchBytes);
  const projectId = fixture.project.id;
  const store = new ProjectStore(fixture.repo);
  try {
    applyNext(
      store,
      [
        ...Object.values(specs).map(nodeAdd),
        bindingInput(
          "E-SELECT-R2",
          bindingFor(projectId, specs.select, boundCommit, [stable]),
        ),
      ],
      "add evidence test nodes and an older binding",
    );

    const invalidSelect = bindingFor(
      projectId,
      specs.select,
      boundCommit,
      [{ path: stable.path, bytes: stable.bytes + 1, sha256: "0".repeat(64) }],
    );
    const validSelect = bindingFor(
      projectId,
      specs.select,
      boundCommit,
      [stable],
    );
    const foreignProject = bindingFor(
      "00000000-0000-4000-8000-000000000000",
      specs.current,
      boundCommit,
      [stable],
    );
    applyNext(
      store,
      [
        bindingInput(
          "E-COMMIT-MISSING",
          bindingFor(
            projectId,
            specs.commitMissing,
            "f".repeat(boundCommit.length),
            [{ path: stable.path, bytes: 999, sha256: "0".repeat(64) }],
          ),
        ),
        bindingInput(
          "E-CURRENT",
          bindingFor(projectId, specs.current, boundCommit, [stable]),
        ),
        bindingInput(
          "E-FILE-CHANGED",
          bindingFor(projectId, specs.fileChanged, boundCommit, [changedOld]),
        ),
        bindingInput(
          "E-FILE-MISSING",
          bindingFor(projectId, specs.fileMissing, boundCommit, [missing]),
        ),
        bindingInput(
          "E-INVALID-MISMATCH",
          bindingFor(projectId, specs.invalidMismatch, boundCommit, [
            { path: stable.path, bytes: stable.bytes + 7, sha256: "1".repeat(64) },
          ]),
        ),
        bindingInput(
          "E-MULTI",
          bindingFor(projectId, specs.multi, boundCommit, [missing, changedOld]),
        ),
        bindingInput(
          "E-NODE-CHANGED",
          bindingFor(projectId, specs.nodeChanged, boundCommit, [stable]),
        ),
        bindingInput(
          "E-NOT-IN-REF",
          bindingFor(projectId, specs.notInRef, divergentCommit, [branch]),
        ),
        bindingInput(
          "E-PARENT-CHILD",
          bindingFor(projectId, specs.parentChild, boundCommit, [stable]),
        ),
        bindingInput("E-SELECT-R3-A", invalidSelect),
        {
          op: "input.add",
          id: "E-IGN-Z",
          kind: "observation",
          text: JSON.stringify(validSelect, null, 2),
          source: SOURCE,
        },
        bindingInput("E-SELECT-R3-B", validSelect),
        bindingInput(
          "E-STATE-ONLY",
          bindingFor(projectId, specs.stateOnly, boundCommit, [stable]),
        ),
        {
          op: "input.add",
          id: "E-IGN-A",
          kind: "observation",
          text: "not JSON",
          source: SOURCE,
        },
        bindingInput("E-IGN-PROJECT", foreignProject),
        {
          op: "input.add",
          id: "E-SOURCE-NEAR-MISS",
          kind: "observation",
          text: "not JSON",
          source: `${SOURCE}-near-miss`,
        },
      ],
      "add valid, superseded, and ignored evidence bindings",
    );

    applyNext(
      store,
      [
        {
          op: "node.update",
          id: specs.stateOnly.id,
          patch: {
            state: "in_progress",
            category: "changed category outside node digest",
            evidence: "changed evidence outside node digest",
          },
        },
        {
          op: "node.update",
          id: specs.nodeChanged.id,
          patch: { title: `${specs.nodeChanged.title} changed` },
        },
        {
          op: "node.update",
          id: specs.multi.id,
          patch: { description: `${specs.multi.description} changed` },
        },
      ],
      "change digest and non-digest node fields",
    );
  } finally {
    store.close();
  }

  writeRepoFile(fixture, "stable 中文.txt", "dirty staged bytes must be ignored\n");
  runGit(fixture, ["add", "--", "stable 中文.txt"]);

  return {
    ...fixture,
    rootCommit,
    divergentCommit,
    boundCommit,
    headCommit,
    specs,
    records: { stable, changedOld, missing, branch },
    revision: 4,
  };
}

function expectedFullCheck(fixture) {
  const nodes = [
    {
      id: "N-COMMIT-MISSING",
      state: "planned",
      status: "invalid",
      inputId: "E-COMMIT-MISSING",
      commit: "f".repeat(fixture.boundCommit.length),
      reasons: ["COMMIT_MISSING"],
    },
    {
      id: "N-CURRENT",
      state: "planned",
      status: "current",
      inputId: "E-CURRENT",
      commit: fixture.boundCommit,
      reasons: [],
    },
    {
      id: "N-FILE-CHANGED",
      state: "planned",
      status: "changed",
      inputId: "E-FILE-CHANGED",
      commit: fixture.boundCommit,
      reasons: ["FILE_CHANGED:changed file.txt"],
    },
    {
      id: "N-FILE-MISSING",
      state: "planned",
      status: "changed",
      inputId: "E-FILE-MISSING",
      commit: fixture.boundCommit,
      reasons: ["FILE_MISSING:missing file.txt"],
    },
    {
      id: "N-INVALID-MISMATCH",
      state: "planned",
      status: "invalid",
      inputId: "E-INVALID-MISMATCH",
      commit: fixture.boundCommit,
      reasons: ["BOUND_FILE_MISMATCH:stable 中文.txt"],
    },
    {
      id: "N-MULTI",
      state: "planned",
      status: "changed",
      inputId: "E-MULTI",
      commit: fixture.boundCommit,
      reasons: [
        "FILE_CHANGED:changed file.txt",
        "FILE_MISSING:missing file.txt",
        "NODE_CHANGED",
      ],
    },
    {
      id: "N-NODE-CHANGED",
      state: "planned",
      status: "changed",
      inputId: "E-NODE-CHANGED",
      commit: fixture.boundCommit,
      reasons: ["NODE_CHANGED"],
    },
    {
      id: "N-NOT-IN-REF",
      state: "planned",
      status: "changed",
      inputId: "E-NOT-IN-REF",
      commit: fixture.divergentCommit,
      reasons: ["COMMIT_NOT_IN_REF"],
    },
    {
      id: "N-PARENT-CHILD",
      state: "done",
      status: "current",
      inputId: "E-PARENT-CHILD",
      commit: fixture.boundCommit,
      reasons: [],
    },
    {
      id: "N-SELECT",
      state: "planned",
      status: "current",
      inputId: "E-SELECT-R3-B",
      commit: fixture.boundCommit,
      reasons: [],
    },
    {
      id: "N-STATE-ONLY",
      state: "in_progress",
      status: "current",
      inputId: "E-STATE-ONLY",
      commit: fixture.boundCommit,
      reasons: [],
    },
    {
      id: "N-UNBOUND-DONE",
      state: "done",
      status: "unbound",
      inputId: null,
      commit: null,
      reasons: [],
    },
  ];
  nodes.sort((left, right) => compareCodepoints(left.id, right.id));
  return {
    projectId: fixture.project.id,
    revision: fixture.revision,
    ref: "HEAD",
    refCommit: fixture.headCommit,
    counts: { current: 4, changed: 5, invalid: 2, unbound: 1 },
    nodes,
    ignoredInputs: ["E-IGN-A", "E-IGN-PROJECT", "E-IGN-Z"],
  };
}

test("createBinding exports an exact canonical binding from committed raw bytes without writes", async (t) => {
  const fixture = initializeRepository(t, "binding project 中文 and spaces");
  const spec = nodeSpec("N-BIND", {
    title: "任务 标题 😀",
    description: "描述 with spaces",
    category: "category excluded from digest",
    state: "blocked",
    acceptance: "验收 exact bytes",
    evidence: "evidence excluded from digest",
  });
  const store = new ProjectStore(fixture.repo);
  try {
    applyNext(store, [nodeAdd(spec)], "add the binding target");
  } finally {
    store.close();
  }

  const leadingPath = "-leading evidence.txt";
  const binaryPath = "a space/中文 文件.bin";
  const executablePath = "bin/run tool";
  const privatePath = "\uE000.txt";
  const emojiPath = "😀.txt";
  const bytesByPath = new Map([
    [leadingPath, Buffer.from("leading dash path\n")],
    [binaryPath, Buffer.from([0x00, 0xff, 0x41, 0x0a, 0x80])],
    [executablePath, Buffer.from("#!/usr/bin/env node\nconsole.log('synthetic');\n")],
    [privatePath, Buffer.from("private-use path\n")],
    [emojiPath, Buffer.from("emoji path\n")],
  ]);
  for (const [path, bytes] of bytesByPath) {
    writeRepoFile(fixture, path, bytes, path === executablePath ? 0o755 : null);
  }
  const commit = commitAll(fixture, "binding source commit");

  writeRepoFile(fixture, binaryPath, "dirty worktree bytes must not bind\n");
  runGit(fixture, ["add", "--", binaryPath]);
  const before = captureTree(fixture.repo);
  const { createBinding } = await evidenceExports();
  const result = await createBinding(fixture.repo, {
    nodeId: spec.id,
    paths: [emojiPath, privatePath, executablePath, binaryPath, leadingPath],
  });

  exactKeys(result, ["revision", "binding"], "createBinding result");
  assert.equal(result.revision, 2);
  const expectedFiles = [...bytesByPath]
    .map(([path, bytes]) => fileRecord(path, bytes))
    .sort((left, right) => compareCodepoints(left.path, right.path));
  assert.deepEqual(result.binding, {
    contract: "pm.evidence-binding",
    version: 1,
    projectId: fixture.project.id,
    nodeId: spec.id,
    nodeSha256: nodeSha256(spec),
    commit,
    files: expectedFiles,
  });
  exactKeys(
    result.binding,
    ["contract", "version", "projectId", "nodeId", "nodeSha256", "commit", "files"],
    "binding",
  );
  for (const [index, file] of result.binding.files.entries()) {
    exactKeys(file, ["path", "bytes", "sha256"], `binding.files[${index}]`);
  }
  assert.deepEqual(result.binding.files.map(({ path }) => path), [
    leadingPath,
    binaryPath,
    executablePath,
    privatePath,
    emojiPath,
  ]);
  assert.match(result.binding.commit, /^[0-9a-f]{40,64}$/u);
  assert.deepEqual(captureTree(fixture.repo), before);
});

test("API validates node, commit, path count/grammar/duplicates, Git types, and project roots", async (t) => {
  const fixture = initializeRepository(t, "validation evidence project");
  const spec = nodeSpec("N-VALIDATE");
  const store = new ProjectStore(fixture.repo);
  try {
    applyNext(store, [nodeAdd(spec)]);
  } finally {
    store.close();
  }

  writeRepoFile(fixture, "regular.txt", "regular\n");
  writeRepoFile(fixture, "dir/file.txt", "nested\n");
  symlinkSync("regular.txt", join(fixture.repo, "link.txt"));
  const baseCommit = commitAll(fixture, "base type commit");
  runGit(fixture, [
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${baseCommit},vendor/module`,
  ]);
  const commit = commitIndex(fixture, "type validation commit");
  const blob = runGit(fixture, ["hash-object", "-w", "--stdin"], {
    input: "standalone blob",
  }).stdout.trim();

  const { createBinding, checkBindings } = await evidenceExports();
  await expectCode(
    () => createBinding(fixture.repo, { nodeId: "bad id", paths: ["regular.txt"] }),
    "INVALID_ARGUMENT",
  );
  await expectCode(
    () => createBinding(fixture.repo, { nodeId: "N-MISSING", paths: ["regular.txt"] }),
    "NOT_FOUND",
  );
  for (const paths of [
    [],
    ["regular.txt", "regular.txt"],
    [""],
    ["/absolute"],
    ["a//b"],
    ["a/./b"],
    ["a/../b"],
    ["a\\b"],
    [".Git/config"],
    ["x/.PM/data"],
    ["control\u0001.txt"],
    Array.from({ length: 201 }, (_, index) => `file-${index}.txt`),
  ]) {
    await expectCode(
      () => createBinding(fixture.repo, { nodeId: spec.id, commit, paths }),
      "INVALID_ARGUMENT",
    );
  }
  for (const path of ["link.txt", "vendor/module", "dir", "missing.txt"]) {
    await expectCode(
      () => createBinding(fixture.repo, { nodeId: spec.id, commit, paths: [path] }),
      "INVALID_ARGUMENT",
    );
  }
  for (const badCommit of ["missing-revision", blob, `${commit}^{tree}`]) {
    await expectCode(
      () => createBinding(fixture.repo, {
        nodeId: spec.id,
        commit: badCommit,
        paths: ["regular.txt"],
      }),
      "INVALID_ARGUMENT",
    );
  }
  await expectCode(
    () => checkBindings(fixture.repo, { nodeId: "bad id" }),
    "INVALID_ARGUMENT",
  );
  await expectCode(
    () => checkBindings(fixture.repo, { nodeId: "N-MISSING" }),
    "NOT_FOUND",
  );

  const nonGit = temporaryDirectory(t, "pm-evidence-non-git-");
  ProjectStore.initialize(nonGit, { name: "Non Git", objective: "Error mapping" });
  const nonGitStore = new ProjectStore(nonGit);
  try {
    applyNext(nonGitStore, [nodeAdd(spec)]);
  } finally {
    nonGitStore.close();
  }
  await expectCode(
    () => createBinding(nonGit, { nodeId: spec.id, paths: ["regular.txt"] }),
    "NOT_A_REPOSITORY",
  );
  await expectCode(() => checkBindings(nonGit, {}), "NOT_A_REPOSITORY");

  const nested = join(fixture.repo, "nested project");
  mkdirSync(nested);
  ProjectStore.initialize(nested, { name: "Nested", objective: "Must not be a Git root" });
  const nestedStore = new ProjectStore(nested);
  try {
    applyNext(nestedStore, [nodeAdd(spec)]);
  } finally {
    nestedStore.close();
  }
  await expectCode(
    () => createBinding(nested, { nodeId: spec.id, paths: ["regular.txt"] }),
    "NOT_A_REPOSITORY",
  );
  await expectCode(() => checkBindings(nested, {}), "NOT_A_REPOSITORY");

  const unmanaged = initializeUnmanagedRepository(t);
  await expectCode(
    () => createBinding(unmanaged.repo, { nodeId: spec.id, paths: ["tracked.txt"] }),
    "NOT_INITIALIZED",
  );
  await expectCode(() => checkBindings(unmanaged.repo, {}), "NOT_INITIALIZED");
});

test("createBinding enforces 200 files, 64 MiB per file, and 256 MiB total", async (t) => {
  const fixture = initializeRepository(t, "size evidence project");
  const spec = nodeSpec("N-SIZE");
  const store = new ProjectStore(fixture.repo);
  try {
    applyNext(store, [nodeAdd(spec)]);
  } finally {
    store.close();
  }
  const baseCommit = commitAll(fixture, "size base commit");
  const tinyBlob = runGit(fixture, ["hash-object", "-w", "--stdin"], {
    input: "x",
  }).stdout.trim();
  const twoHundred = Array.from({ length: 200 }, (_, index) => ({
    object: tinyBlob,
    path: `many/file-${String(index).padStart(3, "0")}.txt`,
  }));
  const boundaryCommit = commitWithEntries(
    fixture,
    baseCommit,
    twoHundred,
    "two hundred evidence files",
  );

  const { createBinding } = await evidenceExports();
  const boundary = await createBinding(fixture.repo, {
    nodeId: spec.id,
    commit: boundaryCommit,
    paths: twoHundred.map(({ path }) => path).reverse(),
  });
  assert.equal(boundary.binding.files.length, 200);
  assert.deepEqual(
    boundary.binding.files.map(({ path }) => path),
    twoHundred.map(({ path }) => path).sort(compareCodepoints),
  );

  const oversizedPath = join(fixture.root, "oversized sparse blob");
  writeSparseFile(oversizedPath, 64 * MIB + 1);
  const oversizedBlob = runGit(fixture, ["hash-object", "-w", oversizedPath], {
    timeout: 120_000,
  }).stdout.trim();
  rmSync(oversizedPath, { force: true });
  const oversizedCommit = commitWithEntries(
    fixture,
    baseCommit,
    [{ object: oversizedBlob, path: "oversized.bin" }],
    "oversized evidence file",
  );
  await expectCode(
    () => createBinding(fixture.repo, {
      nodeId: spec.id,
      commit: oversizedCommit,
      paths: ["oversized.bin"],
    }),
    "INVALID_ARGUMENT",
  );

  const exactPath = join(fixture.root, "exact sparse blob");
  writeSparseFile(exactPath, 64 * MIB);
  const exactBlob = runGit(fixture, ["hash-object", "-w", exactPath], {
    timeout: 120_000,
  }).stdout.trim();
  rmSync(exactPath, { force: true });
  const aggregateEntries = [0, 1, 2, 3].map((index) => ({
    object: exactBlob,
    path: `aggregate/part-${index}.bin`,
  }));
  aggregateEntries.push({ object: tinyBlob, path: "aggregate/extra.bin" });
  const aggregateCommit = commitWithEntries(
    fixture,
    baseCommit,
    aggregateEntries,
    "aggregate oversized evidence files",
  );
  await expectCode(
    () => createBinding(fixture.repo, {
      nodeId: spec.id,
      commit: aggregateCommit,
      paths: aggregateEntries.map(({ path }) => path),
    }),
    "INVALID_ARGUMENT",
  );
});

test("CLI help is trace-style JSON and malformed syntax is INVALID_ARGUMENT", () => {
  let baseline;
  for (const args of [["--help"], ["help"], ["bind", "--help"], ["check", "--help"]]) {
    const payload = assertCliSuccess(
      runEvidenceCli(args, { nodeArgs: ["--trace-warnings"] }),
      `help ${args.join(" ")}`,
    );
    exactKeys(payload, ["usage", "commands"], "help payload");
    assert.equal(payload.usage, "node src/evidence-cli.js <command> [options]");
    exactKeys(payload.commands, ["bind", "check"], "help commands");
    assert.match(payload.commands.bind, /^bind\b/u);
    assert.match(payload.commands.bind, /--project\b/u);
    assert.match(payload.commands.bind, /--node\b/u);
    assert.match(payload.commands.bind, /--file\b/u);
    assert.match(payload.commands.bind, /--input-id\b/u);
    assert.match(payload.commands.bind, /--out\b/u);
    assert.match(payload.commands.check, /^check\b/u);
    assert.match(payload.commands.check, /--project\b/u);
    baseline ??= payload;
    assert.deepEqual(payload, baseline);
  }

  const cases = [
    [],
    ["unknown"],
    ["bind"],
    ["bind", "--project", "/tmp", "--node", "N-X", "--input-id", "E-X", "--out", "/tmp/x"],
    ["bind", "--project", "/tmp", "--node", "N-X", "--file", "a", "--input-id", "E-X"],
    ["bind", "--project", "/tmp", "--node", "N-X", "--file", "a", "--out", "/tmp/x"],
    ["bind", "--project", "/tmp", "--node", "N-X", "--file"],
    ["bind", "--project", "/tmp", "--project", "/tmp", "--node", "N-X", "--file", "a", "--input-id", "E-X", "--out", "/tmp/x"],
    ["bind", "--project", "/tmp", "--node", "N-X", "--file", "a", "--commit", "HEAD", "--commit", "HEAD", "--input-id", "E-X", "--out", "/tmp/x"],
    ["bind", "--project", "/tmp", "--node", "N-X", "--file", "a", "--input-id", "E-X", "--out", "/tmp/x", "extra"],
    ["check"],
    ["check", "--project", "/tmp", "--node", "N-X", "--node", "N-Y"],
    ["check", "--project", "/tmp", "--ref", "HEAD", "--ref", "HEAD"],
    ["check", "--project", "/tmp", "--unknown", "x"],
  ];
  for (const [index, args] of cases.entries()) {
    assertCliFailure(runEvidenceCli(args), "INVALID_ARGUMENT", `invalid syntax ${index}`);
  }
});

test("CLI bind writes one exact 0600 unapplied batch and exact success metadata", async (t) => {
  const fixture = initializeRepository(t, "CLI bind 中文 project");
  const spec = nodeSpec("N-CLI-BIND", {
    title: "CLI bind task 中文",
    description: "CLI bind description",
    acceptance: "CLI bind acceptance",
  });
  const store = new ProjectStore(fixture.repo);
  try {
    applyNext(store, [nodeAdd(spec)]);
  } finally {
    store.close();
  }
  const firstPath = "中文 folder/first file.txt";
  const secondPath = "second.txt";
  const firstBytes = Buffer.from("first committed bytes\n");
  const secondBytes = Buffer.from("second committed bytes\n");
  writeRepoFile(fixture, firstPath, firstBytes);
  writeRepoFile(fixture, secondPath, secondBytes);
  const commit = commitAll(fixture, "CLI bind commit");
  writeRepoFile(fixture, firstPath, "dirty bytes must not enter batch\n");

  const outputDir = temporaryDirectory(t, "pm-evidence-bind-output-");
  const output = join(outputDir, "new evidence batch 中文.json");
  const before = captureTree(fixture.repo);
  const payload = assertCliSuccess(
    runEvidenceCli(
      [
        "bind",
        "--project",
        fixture.repo,
        "--node",
        spec.id,
        "--file",
        secondPath,
        "--file",
        firstPath,
        "--commit",
        commit,
        "--input-id",
        "E-CLI-BIND",
        "--out",
        output,
      ],
      { env: fixture.gitEnv },
    ),
    "bind success",
  );
  exactKeys(
    payload,
    ["out", "nodeId", "commit", "files", "inputId", "expectedRevision"],
    "bind stdout",
  );
  assert.deepEqual(payload, {
    out: output,
    nodeId: spec.id,
    commit,
    files: 2,
    inputId: "E-CLI-BIND",
    expectedRevision: 2,
  });
  assertPosixMode(statSync(output).mode, 0o600);

  const expectedBinding = bindingFor(fixture.project.id, spec, commit, [
    fileRecord(firstPath, firstBytes),
    fileRecord(secondPath, secondBytes),
  ]);
  const batch = JSON.parse(readFileSync(output, "utf8"));
  assert.deepEqual(batch, {
    expectedRevision: 2,
    actor: "evidence-cli",
    reason: `bind evidence for ${spec.id}`,
    changes: [
      {
        op: "input.add",
        id: "E-CLI-BIND",
        kind: "observation",
        text: canonicalJson(expectedBinding),
        source: SOURCE,
      },
    ],
  });
  assert.equal(batch.changes[0].text, canonicalJson(JSON.parse(batch.changes[0].text)));

  const verify = new ProjectStore(fixture.repo);
  try {
    assert.equal(verify.info().revision, 2);
    assert.equal(verify.tree({ rootId: spec.id })[0].state, spec.state);
    assert.throws(() => verify.input("E-CLI-BIND"), (error) => error?.code === "NOT_FOUND");
  } finally {
    verify.close();
  }
  assert.deepEqual(captureTree(fixture.repo), before);
});

test("CLI preserves every listed error code and never replaces an existing output", (t) => {
  const fixture = initializeRepository(t, "CLI errors evidence project");
  const spec = nodeSpec("N-CLI-ERRORS");
  const store = new ProjectStore(fixture.repo);
  try {
    applyNext(store, [
      nodeAdd(spec),
      {
        op: "input.add",
        id: "E-CONFLICT",
        kind: "observation",
        text: "synthetic pre-existing input",
        source: "synthetic setup",
      },
    ]);
  } finally {
    store.close();
  }
  writeRepoFile(fixture, "tracked file.txt", "tracked\n");
  const commit = commitAll(fixture, "CLI error commit");
  const outputDir = temporaryDirectory(t, "pm-evidence-error-output-");
  const argsFor = (inputId, output, extra = []) => [
    "bind",
    "--project",
    fixture.repo,
    "--node",
    spec.id,
    "--file",
    "tracked file.txt",
    "--commit",
    commit,
    "--input-id",
    inputId,
    "--out",
    output,
    ...extra,
  ];

  const invalidOutput = join(outputDir, "invalid.json");
  assertCliFailure(
    runEvidenceCli(argsFor("bad id", invalidOutput), { env: fixture.gitEnv }),
    "INVALID_ARGUMENT",
    "invalid input id",
  );
  assert.equal(existsSync(invalidOutput), false);

  const missingNodeOutput = join(outputDir, "missing-node.json");
  const missingNodeArgs = argsFor("E-MISSING-NODE", missingNodeOutput);
  missingNodeArgs[missingNodeArgs.indexOf(spec.id)] = "N-MISSING";
  assertCliFailure(
    runEvidenceCli(missingNodeArgs, { env: fixture.gitEnv }),
    "NOT_FOUND",
    "missing node",
  );
  assert.equal(existsSync(missingNodeOutput), false);

  const conflictOutput = join(outputDir, "conflict.json");
  assertCliFailure(
    runEvidenceCli(argsFor("E-CONFLICT", conflictOutput), { env: fixture.gitEnv }),
    "CONFLICT",
    "input conflict",
  );
  assert.equal(existsSync(conflictOutput), false);

  const existingOutput = join(outputDir, "existing.json");
  const existingBytes = Buffer.from("EXISTING OUTPUT MUST SURVIVE");
  writeFileSync(existingOutput, existingBytes, { mode: 0o640 });
  assertCliFailure(
    runEvidenceCli(argsFor("E-OUTPUT-EXISTS", existingOutput), { env: fixture.gitEnv }),
    "OUTPUT_EXISTS",
    "existing output",
  );
  assert.deepEqual(readFileSync(existingOutput), existingBytes);
  assertPosixMode(statSync(existingOutput).mode, 0o640);

  const badCommitOutput = join(outputDir, "bad-commit.json");
  const badCommitArgs = argsFor("E-BAD-COMMIT", badCommitOutput);
  badCommitArgs[badCommitArgs.indexOf(commit)] = "missing-revision";
  assertCliFailure(
    runEvidenceCli(badCommitArgs, { env: fixture.gitEnv }),
    "INVALID_ARGUMENT",
    "bad commit",
  );
  assert.equal(existsSync(badCommitOutput), false);

  const nonGit = temporaryDirectory(t, "pm-evidence-cli-non-git-");
  ProjectStore.initialize(nonGit, { name: "Non Git", objective: "CLI mapping" });
  const nonGitStore = new ProjectStore(nonGit);
  try {
    applyNext(nonGitStore, [nodeAdd(nodeSpec("N-NON-GIT"))]);
  } finally {
    nonGitStore.close();
  }
  const nonGitOutput = join(outputDir, "non-git.json");
  assertCliFailure(
    runEvidenceCli([
      "bind",
      "--project",
      nonGit,
      "--node",
      "N-NON-GIT",
      "--file",
      "file.txt",
      "--input-id",
      "E-NON-GIT",
      "--out",
      nonGitOutput,
    ]),
    "NOT_A_REPOSITORY",
    "not a repository",
  );
  assert.equal(existsSync(nonGitOutput), false);

  const unmanaged = initializeUnmanagedRepository(t, "CLI uninitialized repo");
  const unmanagedOutput = join(outputDir, "not-initialized.json");
  assertCliFailure(
    runEvidenceCli([
      "bind",
      "--project",
      unmanaged.repo,
      "--node",
      spec.id,
      "--file",
      "tracked.txt",
      "--input-id",
      "E-NOT-INITIALIZED",
      "--out",
      unmanagedOutput,
    ], { env: unmanaged.gitEnv }),
    "NOT_INITIALIZED",
    "not initialized",
  );
  assert.equal(existsSync(unmanagedOutput), false);
});

test("checkBindings classifies every status and reason, selects the latest valid record, and is read-only", async (t) => {
  const fixture = await makeCheckFixture(t);
  const before = captureTree(fixture.repo);
  const { checkBindings } = await evidenceExports();
  const result = await checkBindings(fixture.repo, {});
  const expected = expectedFullCheck(fixture);

  exactKeys(
    result,
    ["projectId", "revision", "ref", "refCommit", "counts", "nodes", "ignoredInputs"],
    "check result",
  );
  exactKeys(result.counts, ["current", "changed", "invalid", "unbound"], "counts");
  assert.deepEqual(result, expected);
  for (const [index, node] of result.nodes.entries()) {
    exactKeys(
      node,
      ["id", "state", "status", "inputId", "commit", "reasons"],
      `nodes[${index}]`,
    );
    assert.deepEqual(node.reasons, [...new Set(node.reasons)].sort(compareCodepoints));
  }
  assert.deepEqual(
    result.nodes.map(({ id }) => id),
    result.nodes.map(({ id }) => id).sort(compareCodepoints),
  );
  assert.equal(result.nodes.some(({ id }) => id === "N-PARENT"), false);
  assert.equal(result.nodes.some(({ id }) => id === "N-UNBOUND-PLANNED"), false);
  assert.deepEqual(captureTree(fixture.repo), before);
});

test("checkBindings node scope is exact, includes unbound requested nodes, preserves ref text, and reports NOT_FOUND", async (t) => {
  const fixture = await makeCheckFixture(t);
  const { checkBindings } = await evidenceExports();

  const planned = await checkBindings(fixture.repo, {
    nodeId: "N-UNBOUND-PLANNED",
    ref: fixture.boundCommit,
  });
  assert.deepEqual(planned, {
    projectId: fixture.project.id,
    revision: fixture.revision,
    ref: fixture.boundCommit,
    refCommit: fixture.boundCommit,
    counts: { current: 0, changed: 0, invalid: 0, unbound: 1 },
    nodes: [
      {
        id: "N-UNBOUND-PLANNED",
        state: "planned",
        status: "unbound",
        inputId: null,
        commit: null,
        reasons: [],
      },
    ],
    ignoredInputs: ["E-IGN-A", "E-IGN-PROJECT", "E-IGN-Z"],
  });

  const parent = await checkBindings(fixture.repo, { nodeId: "N-PARENT" });
  assert.deepEqual(parent.nodes, [
    {
      id: "N-PARENT",
      state: "done",
      status: "unbound",
      inputId: null,
      commit: null,
      reasons: [],
    },
  ]);
  assert.deepEqual(parent.counts, { current: 0, changed: 0, invalid: 0, unbound: 1 });
  await expectCode(
    () => checkBindings(fixture.repo, { nodeId: "N-DOES-NOT-EXIST" }),
    "NOT_FOUND",
  );
});

test("CLI check exactly matches the API and exits zero when changed and invalid bindings exist", async (t) => {
  const fixture = await makeCheckFixture(t);
  const { checkBindings } = await evidenceExports();
  const expectedFull = await checkBindings(fixture.repo, {});
  const expectedOne = await checkBindings(fixture.repo, {
    nodeId: "N-CURRENT",
    ref: fixture.boundCommit,
  });
  const before = captureTree(fixture.repo);

  const full = assertCliSuccess(
    runEvidenceCli(["check", "--project", fixture.repo], { env: fixture.gitEnv }),
    "full check",
  );
  assert.deepEqual(full, expectedFull);
  assert.ok(full.counts.changed > 0);
  assert.ok(full.counts.invalid > 0);

  const one = assertCliSuccess(
    runEvidenceCli([
      "check",
      "--project",
      fixture.repo,
      "--node",
      "N-CURRENT",
      "--ref",
      fixture.boundCommit,
    ], { env: fixture.gitEnv }),
    "single-node check",
  );
  assert.deepEqual(one, expectedOne);

  assertCliFailure(
    runEvidenceCli([
      "check",
      "--project",
      fixture.repo,
      "--node",
      "N-DOES-NOT-EXIST",
    ], { env: fixture.gitEnv }),
    "NOT_FOUND",
    "missing check node",
  );
  assert.deepEqual(captureTree(fixture.repo), before);
});

test("Git calls clear inherited GIT_* state, disable fsmonitor/lazy fetch, avoid shell injection, and preserve the repository", { skip: POSIX_GIT_FIXTURE_SKIP }, (t) => {
  const fixture = initializeRepository(t, "protected evidence project");
  const spec = nodeSpec("N-PROTECTED");
  const store = new ProjectStore(fixture.repo);
  try {
    applyNext(store, [nodeAdd(spec)]);
  } finally {
    store.close();
  }
  writeRepoFile(fixture, "protected file.txt", "protected committed bytes\n");
  const commit = commitAll(fixture, "protected evidence commit");

  const realGit = findExecutable("git");
  const fakeBin = temporaryDirectory(t, "pm-evidence-git-wrapper-");
  const log = join(fakeBin, "git-calls.jsonl");
  const wrapper = join(fakeBin, "git");
  writeFileSync(
    wrapper,
    `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\nimport { spawnSync } from "node:child_process";\nconst git = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("GIT_")));\nappendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), git }) + "\\n");\nconst result = spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), { env: process.env, stdio: "inherit" });\nif (result.error) { process.stderr.write(result.error.message + "\\n"); process.exit(127); }\nif (result.signal) process.kill(process.pid, result.signal);\nprocess.exit(result.status ?? 1);\n`,
  );
  chmodSync(wrapper, 0o755);

  const decoy = initializeUnmanagedRepository(t, "decoy evidence repository");
  const traceMarker = join(fakeBin, "GIT_TRACE_MUST_NOT_EXIST");
  const commandMarker = join(fakeBin, "SHELL_OR_DIFF_MUST_NOT_RUN");
  const malicious = join(fakeBin, "malicious command");
  writeFileSync(
    malicious,
    `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(commandMarker)}, "called\\n");\n`,
  );
  chmodSync(malicious, 0o755);
  runGit(fixture, ["config", "diff.external", malicious]);
  runGit(fixture, ["config", "core.fsmonitor", malicious]);
  const outputDir = temporaryDirectory(t, "pm-evidence-protected-output-");
  const output = join(outputDir, "binding.json");
  const shellMarker = join(fakeBin, "SHELL_INJECTION_MUST_NOT_EXIST");
  const before = captureTree(fixture.repo);
  const payload = assertCliSuccess(
    runEvidenceCli([
      "bind",
      "--project",
      fixture.repo,
      "--node",
      spec.id,
      "--file",
      "protected file.txt",
      "--commit",
      commit,
      "--input-id",
      "E-PROTECTED",
      "--out",
      output,
    ], {
      env: {
        ...fixture.gitEnv,
        PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ""}`,
        GIT_DIR: join(decoy.repo, ".git"),
        GIT_WORK_TREE: decoy.repo,
        GIT_INDEX_FILE: join(decoy.repo, ".git", "index"),
        GIT_OBJECT_DIRECTORY: join(decoy.repo, ".git", "objects"),
        GIT_COMMON_DIR: join(decoy.repo, ".git"),
        GIT_TRACE: traceMarker,
        GIT_EXTERNAL_DIFF: malicious,
        GIT_PAGER: malicious,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "alias.rev-parse",
        GIT_CONFIG_VALUE_0: `!touch ${shellMarker}`,
      },
    }),
    "protected bind",
  );
  assert.equal(payload.commit, commit);
  assert.equal(existsSync(traceMarker), false);
  assert.equal(existsSync(commandMarker), false);
  assert.equal(existsSync(shellMarker), false);
  assert.deepEqual(captureTree(fixture.repo), before);

  const calls = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.ok(calls.length >= 3, "expected multiple bounded Git reads");
  for (const [index, call] of calls.entries()) {
    assert.equal(call.git.GIT_DIR, undefined, `call ${index} inherited GIT_DIR`);
    assert.equal(call.git.GIT_WORK_TREE, undefined, `call ${index} inherited GIT_WORK_TREE`);
    assert.equal(call.git.GIT_INDEX_FILE, undefined, `call ${index} inherited GIT_INDEX_FILE`);
    assert.equal(call.git.GIT_OBJECT_DIRECTORY, undefined, `call ${index} inherited object directory`);
    assert.equal(call.git.GIT_COMMON_DIR, undefined, `call ${index} inherited common directory`);
    assert.equal(call.git.GIT_TRACE, undefined, `call ${index} inherited tracing`);
    assert.equal(call.git.GIT_EXTERNAL_DIFF, undefined, `call ${index} inherited external diff`);
    assert.equal(call.git.GIT_PAGER, undefined, `call ${index} inherited pager`);
    assert.equal(call.git.GIT_CONFIG_COUNT, undefined, `call ${index} inherited config injection`);
    assert.equal(call.git.GIT_OPTIONAL_LOCKS, "0", `call ${index} did not disable locks`);
    assert.equal(call.git.GIT_NO_LAZY_FETCH, "1", `call ${index} allowed lazy fetch`);
    const fsmonitorIndex = call.argv.indexOf("core.fsmonitor=false");
    assert.ok(fsmonitorIndex > 0 && call.argv[fsmonitorIndex - 1] === "-c");
    assert.equal(call.argv.includes("diff"), false, `call ${index} invoked diff`);
  }

  const injectedOutput = join(outputDir, "injected.json");
  assertCliFailure(
    runEvidenceCli([
      "bind",
      "--project",
      fixture.repo,
      "--node",
      spec.id,
      "--file",
      "protected file.txt",
      "--commit",
      `HEAD;touch ${shellMarker}`,
      "--input-id",
      "E-INJECTED",
      "--out",
      injectedOutput,
    ], { env: { ...fixture.gitEnv, PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ""}` } }),
    "INVALID_ARGUMENT",
    "shell-like ref",
  );
  assert.equal(existsSync(shellMarker), false);
  assert.equal(existsSync(injectedOutput), false);
});
