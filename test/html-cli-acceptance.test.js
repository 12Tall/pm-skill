import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { validateBatch, validateProject } from "../src/project-validation.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const htmlCliPath = fileURLToPath(new URL("../src/html-cli.js", import.meta.url));
const GENERATED_MARKER = "<!-- pm-skill:plan-html v1 -->";

function temporaryDirectory(t, prefix = "pm-html-cli-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function temporaryProject(t, prefix) {
  const parent = temporaryDirectory(t, prefix);
  const project = join(parent, "project");
  mkdirSync(project);
  return project;
}

function validatedProjectFixture(value) {
  validateProject(value);
  return value;
}

function validatedBatchFixture(value) {
  validateBatch(value);
  return value;
}

function initializeProject(project, value) {
  ProjectStore.initialize(project, validatedProjectFixture(value));
}

function batch(expectedRevision, changes) {
  return validatedBatchFixture({
    expectedRevision,
    actor: "html-cli-acceptance-tester",
    reason: "exercise the published T-030 CLI contract",
    changes,
  });
}

function userInput(id, text) {
  return {
    op: "input.add",
    id,
    kind: "user",
    text,
    source: "synthetic HTML CLI fixture",
  };
}

function projectNode(id, overrides = {}) {
  return {
    op: "node.add",
    id,
    title: `Synthetic CLI task ${id}`,
    ...overrides,
  };
}

function propose(id, nodeId, points) {
  return {
    op: "workload.propose",
    id,
    nodeId,
    points,
    rationale: `Synthetic estimate for ${nodeId}`,
  };
}

function confirm(id, inputId) {
  return { op: "workload.confirm", id, inputId };
}

function createProject(t, prefix = "pm-html-cli-project-") {
  const project = temporaryProject(t, prefix);
  initializeProject(project, {
    name: "HTML CLI synthetic project",
    objective: "Export one offline read-only task view",
  });
  const details = {
    raw: "RAW-CLI-INPUT-MUST-NOT-LEAK",
    sourceId: "U-CLI-SOURCE-LEAK",
    inQuestionId: "Q-CLI-IN-LEAK",
    inQuestionText: "CLI-IN-QUESTION-TEXT-LEAK",
    outQuestionId: "Q-CLI-OUT-LEAK",
    outQuestionText: "CLI-OUT-QUESTION-TEXT-LEAK",
    description: "CLI-DESCRIPTION-LEAK",
    acceptance: "CLI-ACCEPTANCE-LEAK",
    evidence: "CLI-EVIDENCE-LEAK",
    category: "CLI-CATEGORY-KEEP",
    rootTitle: "CLI-ROOT-TITLE-KEEP",
    childTitle: "CLI-CHILD-TITLE-KEEP",
    outsideTitle: "CLI-OUTSIDE-TITLE",
  };
  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        userInput(details.sourceId, details.raw),
        {
          op: "question.add",
          id: details.inQuestionId,
          text: details.inQuestionText,
          inputId: details.sourceId,
        },
        {
          op: "question.add",
          id: details.outQuestionId,
          text: details.outQuestionText,
          inputId: details.sourceId,
        },
        projectNode("CLI-ROOT", {
          title: details.rootTitle,
          category: "CLI-ROOT-CATEGORY",
        }),
        projectNode("CLI-CHILD", {
          parentId: "CLI-ROOT",
          title: details.childTitle,
          description: details.description,
          category: details.category,
          state: "blocked",
          inputId: details.sourceId,
          acceptance: details.acceptance,
          evidence: details.evidence,
          questionIds: [details.inQuestionId],
        }),
        projectNode("CLI-OUTSIDE", {
          title: details.outsideTitle,
          category: "CLI-OUTSIDE-CATEGORY",
          questionIds: [details.outQuestionId],
        }),
        propose("W-CLI-CHILD", "CLI-CHILD", 3),
        confirm("W-CLI-CHILD", details.sourceId),
        propose("W-CLI-OUTSIDE", "CLI-OUTSIDE", 2),
        confirm("W-CLI-OUTSIDE", details.sourceId),
      ]),
    );
  } finally {
    store.close();
  }
  return { project, details };
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [htmlCliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 20000,
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function parseSingleJsonLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "");
  assert.equal(trimmed.split("\n").length, 1);
  return JSON.parse(trimmed);
}

function assertFailure(result, code) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseSingleJsonLine(result.stderr);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.deepEqual(Object.keys(payload.error).sort(), ["code", "message"]);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  return payload;
}

function assertSuccess(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const payload = parseSingleJsonLine(result.stdout);
  assert.deepEqual(Object.keys(payload).sort(), [
    "bytes",
    "details",
    "gitIgnored",
    "nodes",
    "out",
    "revision",
  ]);
  return payload;
}

function captureProject(project) {
  const store = new ProjectStore(project);
  try {
    return {
      info: store.info(),
      tree: store.tree(),
      history: store.history(),
      progress: store.progress(),
    };
  } finally {
    store.close();
  }
}

function countNodes(nodes) {
  return nodes.reduce((count, node) => count + 1 + countNodes(node.children), 0);
}

function mode(path) {
  return statSync(path).mode & 0o777;
}

function assertMarkerInFirst512(path) {
  const prefix = readFileSync(path).subarray(0, 512).toString("utf8");
  assert.ok(prefix.includes(GENERATED_MARKER));
}

function visibleHtmlText(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " ")
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function assertHeaderFormat(html, { name, objective, revision }) {
  const text = visibleHtmlText(html);
  const generatedTimes = text.match(/\b\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\b/gu) ?? [];
  assert.equal(generatedTimes.length, 1, "expected one minute-precision UTC generation time");
  const tokens = [name, objective, `版本 ${revision}`, generatedTimes[0], "只读快照"];
  let offset = -1;
  for (const token of tokens) {
    const nextOffset = text.indexOf(token, offset + 1);
    assert.ok(nextOffset > offset, `header token is missing or out of order: ${token}`);
    offset = nextOffset;
  }
  assert.doesNotMatch(text, /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u);
  assert.doesNotMatch(text, /\b\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/u);
}

test("--help and invalid syntax do not initialize or open a project database", (t) => {
  const project = temporaryProject(t, "pm-html-cli-help-");
  const help = runCli(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stderr, "");
  assert.notEqual(help.stdout, "");
  assert.equal(existsSync(join(project, ".pm")), false);

  const invalidCases = [
    [],
    ["unknown"],
    ["export"],
    ["export", "--project", project, "--unknown"],
    ["export", "--project", project, "--project", project],
    ["export", "--project", project, "--out"],
    ["export", "--project", project, "--root"],
    ["export", "--project", project, "extra"],
  ];
  for (const args of invalidCases) {
    assertFailure(runCli(args), "INVALID_ARGUMENT");
  }
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("an uninitialized project returns NOT_INITIALIZED and creates neither database nor output", (t) => {
  const project = temporaryProject(t, "pm-html-cli-uninitialized-");
  const outputDirectory = temporaryDirectory(t, "pm-html-cli-uninitialized-out-");
  const output = join(outputDirectory, "plan.html");
  const entriesBefore = readdirSync(outputDirectory);

  const result = runCli(["export", "--project", project, "--out", output]);
  assertFailure(result, "NOT_INITIALIZED");
  assert.equal(existsSync(join(project, ".pm")), false);
  assert.equal(existsSync(output), false);
  assert.deepEqual(readdirSync(outputDirectory), entriesBefore);
});

test("default export reports exact metadata, writes mode 0600 with the marker, and leaves database bytes and all stored state unchanged", (t) => {
  const { project } = createProject(t, "pm-html-cli-default-");
  const output = join(project, ".pm", "plan.html");
  const dbPath = projectDatabasePath(project);
  const beforeBytes = readFileSync(dbPath);
  const before = captureProject(project);

  const result = runCli(["export", "--project", project]);
  const payload = assertSuccess(result);
  assert.equal(existsSync(output), true);
  const html = readFileSync(output);
  const source = html.toString("utf8");
  assertMarkerInFirst512(output);
  assertPosixMode(mode(output), 0o600);
  assert.equal(payload.bytes, html.byteLength);
  assert.equal(payload.revision, before.info.revision);
  assert.equal(payload.nodes, countNodes(before.tree));
  assert.equal(payload.details, true);
  assert.equal(payload.gitIgnored, null);
  assert.equal(typeof payload.out, "string");
  assert.equal(resolve(repositoryRoot, payload.out), output);
  assert.match(source, /<html\b[^>]*\blang=["']zh-CN["']/iu);
  assertHeaderFormat(source, {
    name: "HTML CLI synthetic project",
    objective: "Export one offline read-only task view",
    revision: payload.revision,
  });

  assert.deepEqual(readFileSync(dbPath), beforeBytes);
  assert.deepEqual(captureProject(project), before);
});

test("--root exports only that branch and its questions; a missing root returns NOT_FOUND without a file", (t) => {
  const { project, details } = createProject(t, "pm-html-cli-root-");
  const outputDirectory = temporaryDirectory(t, "pm-html-cli-root-out-");
  const branchOutput = join(outputDirectory, "branch.html");
  const result = runCli([
    "export",
    "--project",
    project,
    "--root",
    "CLI-ROOT",
    "--out",
    branchOutput,
  ]);
  const payload = assertSuccess(result);
  assert.equal(payload.nodes, 2);
  const html = readFileSync(branchOutput, "utf8");
  assert.ok(html.includes(details.rootTitle));
  assert.ok(html.includes(details.childTitle));
  assert.ok(html.includes(details.inQuestionId));
  assert.ok(html.includes(details.inQuestionText));
  assert.equal(html.includes(details.outsideTitle), false);
  assert.equal(html.includes(details.outQuestionId), false);
  assert.equal(html.includes(details.outQuestionText), false);

  const missingOutput = join(outputDirectory, "missing.html");
  const missing = runCli([
    "export",
    "--project",
    project,
    "--root",
    "DOES-NOT-EXIST",
    "--out",
    missingOutput,
  ]);
  assertFailure(missing, "NOT_FOUND");
  assert.equal(existsSync(missingOutput), false);
  assert.deepEqual(readdirSync(outputDirectory).sort(), ["branch.html"]);
});

test("--no-details removes every contracted detail and question sentinel from the complete HTML source", (t) => {
  const { project, details } = createProject(t, "pm-html-cli-no-details-");
  const outputDirectory = temporaryDirectory(t, "pm-html-cli-no-details-out-");
  const output = join(outputDirectory, "plan.html");
  const result = runCli([
    "export",
    "--project",
    project,
    "--no-details",
    "--out",
    output,
  ]);
  const payload = assertSuccess(result);
  assert.equal(payload.details, false);
  const html = readFileSync(output, "utf8");

  for (const forbidden of [
    details.description,
    details.acceptance,
    details.evidence,
    details.sourceId,
    details.inQuestionId,
    details.inQuestionText,
    details.outQuestionId,
    details.outQuestionText,
    details.raw,
  ]) {
    assert.equal(html.includes(forbidden), false, `--no-details leaked ${forbidden}`);
  }
  assert.ok(html.includes(details.rootTitle));
  assert.ok(html.includes(details.childTitle));
  assert.ok(html.includes(details.category));

  const disclosures = html.match(/<details\b/giu) ?? [];
  const summaries = [
    ...html.matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>/giu),
  ];
  assert.equal(disclosures.length, 1, "--no-details must retain only the parent tree disclosure");
  assert.equal(summaries.length, 1, "leaves must not retain empty disclosures with --no-details");
  const summaryText = visibleHtmlText(summaries[0][1]);
  assert.ok(summaryText.includes(details.rootTitle));
  assert.equal(summaryText.includes(details.childTitle), false);
  assert.equal(summaryText.includes(details.outsideTitle), false);
  assert.equal(summaryText.includes("详情"), false);
});

test("relative --out is resolved from the caller cwd, while a missing parent is INVALID_ARGUMENT and is not created", (t) => {
  const { project } = createProject(t, "pm-html-cli-relative-");
  const caller = temporaryDirectory(t, "pm-html-cli-caller-");
  mkdirSync(join(caller, "exports"));

  const success = runCli(
    ["export", "--project", project, "--out", join("exports", "view.html")],
    { cwd: caller },
  );
  const payload = assertSuccess(success);
  assert.equal(resolve(caller, payload.out), join(caller, "exports", "view.html"));
  assert.equal(existsSync(join(caller, "exports", "view.html")), true);
  assert.equal(existsSync(join(project, "exports", "view.html")), false);

  const missingParent = join("missing-parent", "view.html");
  const failure = runCli(
    ["export", "--project", project, "--out", missingParent],
    { cwd: caller },
  );
  assertFailure(failure, "INVALID_ARGUMENT");
  assert.equal(existsSync(join(caller, "missing-parent")), false);
});

test("overwrite requires the marker wholly within the first 512 bytes; failures preserve old bytes and successful replacement is atomic-looking mode 0600 with no temp leftovers", (t) => {
  const { project } = createProject(t, "pm-html-cli-overwrite-");
  const outputDirectory = temporaryDirectory(t, "pm-html-cli-overwrite-out-");

  const ordinary = join(outputDirectory, "ordinary.html");
  const ordinaryBytes = Buffer.from("ordinary user-owned file");
  writeFileSync(ordinary, ordinaryBytes);
  assertFailure(
    runCli(["export", "--project", project, "--out", ordinary]),
    "OUTPUT_EXISTS",
  );
  assert.deepEqual(readFileSync(ordinary), ordinaryBytes);

  const lateMarker = join(outputDirectory, "late-marker.html");
  const lateBytes = Buffer.concat([
    Buffer.alloc(512, "x"),
    Buffer.from(GENERATED_MARKER),
  ]);
  writeFileSync(lateMarker, lateBytes);
  assertFailure(
    runCli(["export", "--project", project, "--out", lateMarker]),
    "OUTPUT_EXISTS",
  );
  assert.deepEqual(readFileSync(lateMarker), lateBytes);

  const generated = join(outputDirectory, "generated.html");
  writeFileSync(generated, `${"x".repeat(100)}${GENERATED_MARKER}\nOLD-GENERATED-BYTES`);
  chmodSync(generated, 0o644);
  const replaced = runCli(["export", "--project", project, "--out", generated]);
  const payload = assertSuccess(replaced);
  assertMarkerInFirst512(generated);
  assert.equal(readFileSync(generated, "utf8").includes("OLD-GENERATED-BYTES"), false);
  assertPosixMode(mode(generated), 0o600);
  assert.equal(payload.bytes, readFileSync(generated).byteLength);
  assert.deepEqual(readdirSync(outputDirectory).sort(), [
    "generated.html",
    "late-marker.html",
    "ordinary.html",
  ]);
});

test("target symlinks, directories, and hard links are INVALID_ARGUMENT and leave their referents unchanged", (t) => {
  const { project } = createProject(t, "pm-html-cli-target-types-");
  const outputDirectory = temporaryDirectory(t, "pm-html-cli-target-types-out-");

  const referent = join(outputDirectory, "referent.html");
  writeFileSync(referent, "SYMLINK-REFERENT-UNCHANGED");
  const symbolic = join(outputDirectory, "symbolic.html");
  symlinkSync(referent, symbolic);
  assertFailure(
    runCli(["export", "--project", project, "--out", symbolic]),
    "INVALID_ARGUMENT",
  );
  assert.equal(lstatSync(symbolic).isSymbolicLink(), true);
  assert.equal(readFileSync(referent, "utf8"), "SYMLINK-REFERENT-UNCHANGED");

  const directoryTarget = join(outputDirectory, "directory.html");
  mkdirSync(directoryTarget);
  assertFailure(
    runCli(["export", "--project", project, "--out", directoryTarget]),
    "INVALID_ARGUMENT",
  );
  assert.equal(statSync(directoryTarget).isDirectory(), true);

  const original = join(outputDirectory, "hard-original.html");
  const hardTarget = join(outputDirectory, "hard-target.html");
  const hardBytes = Buffer.from(`${GENERATED_MARKER}\nHARD-LINK-BYTES`);
  writeFileSync(original, hardBytes);
  linkSync(original, hardTarget);
  assert.ok(statSync(hardTarget).nlink > 1);
  assertFailure(
    runCli(["export", "--project", project, "--out", hardTarget]),
    "INVALID_ARGUMENT",
  );
  assert.deepEqual(readFileSync(original), hardBytes);
  assert.deepEqual(readFileSync(hardTarget), hardBytes);
});

test("a symbolic-link output parent is INVALID_ARGUMENT and no file or temporary file appears in its referent", (t) => {
  const { project } = createProject(t, "pm-html-cli-parent-link-");
  const parent = temporaryDirectory(t, "pm-html-cli-parent-link-out-");
  const realDirectory = join(parent, "real");
  const linkedDirectory = join(parent, "linked");
  mkdirSync(realDirectory);
  symlinkSync(realDirectory, linkedDirectory, "dir");

  const result = runCli([
    "export",
    "--project",
    project,
    "--out",
    join(linkedDirectory, "plan.html"),
  ]);
  assertFailure(result, "INVALID_ARGUMENT");
  assert.deepEqual(readdirSync(realDirectory), []);
  assert.equal(lstatSync(linkedDirectory).isSymbolicLink(), true);
});

test("gitIgnored is false for a visible Git path, true after the same output is ignored, and null outside Git", (t) => {
  const nonGit = createProject(t, "pm-html-cli-non-git-");
  const nonGitResult = assertSuccess(runCli(["export", "--project", nonGit.project]));
  assert.equal(nonGitResult.gitIgnored, null);

  const root = temporaryDirectory(t, "pm-html-cli-git-");
  const home = join(root, "isolated-home");
  const repository = join(root, "repository");
  mkdirSync(home);
  mkdirSync(repository);
  const gitEnvironment = {
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, "empty-gitconfig"),
  };
  writeFileSync(gitEnvironment.GIT_CONFIG_GLOBAL, "");
  const initialized = spawnSync("git", ["init", "-q", repository], {
    encoding: "utf8",
    env: { ...process.env, ...gitEnvironment },
  });
  assert.equal(initialized.status, 0, initialized.stderr);

  const project = join(repository, "project");
  mkdirSync(project);
  initializeProject(project, {
    name: "Git ignored HTML project",
    objective: "Report output ignore state",
  });

  const visible = assertSuccess(
    runCli(["export", "--project", project], { env: gitEnvironment }),
  );
  assert.equal(visible.gitIgnored, false);

  writeFileSync(join(repository, ".gitignore"), "project/.pm/\n");
  const ignored = assertSuccess(
    runCli(["export", "--project", project], { env: gitEnvironment }),
  );
  assert.equal(ignored.gitIgnored, true);
  assert.equal(existsSync(join(project, ".pm", "plan.html")), true);
});
