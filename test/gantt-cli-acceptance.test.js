import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { renderPlanHtml } from "../src/html-view.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { validateBatch, validateProject } from "../src/project-validation.js";
import { readRepoSnapshot } from "../src/repo-snapshot.js";
import { renderRepoHtml } from "../src/repo-view.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const htmlCliPath = fileURLToPath(new URL("../src/html-cli.js", import.meta.url));
const GANTT_MARKER = "<!-- pm-skill:gantt-html v1 -->";
const PLAN_MARKER = "<!-- pm-skill:plan-html v1 -->";
const REPO_MARKER = "<!-- pm-skill:repo-html v1 -->";

function temporaryDirectory(t, prefix = "pm-gantt-cli-acceptance-") {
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

function validatedProject(value) {
  validateProject(value);
  return value;
}

function validatedBatch(value) {
  validateBatch(value);
  return value;
}

function batch(expectedRevision, changes) {
  return validatedBatch({
    expectedRevision,
    actor: "gantt-cli-acceptance-tester",
    reason: "exercise the published T-036 CLI contract",
    changes,
  });
}

function task(id, title, overrides = {}) {
  return {
    op: "node.add",
    id,
    title,
    acceptance: `Synthetic acceptance for ${id}`,
    evidence: `Synthetic evidence for ${id}`,
    ...overrides,
  };
}

function state(id, value) {
  return { op: "node.update", id, patch: { state: value } };
}

function userInput(id, text = `Synthetic confirmation ${id}`) {
  return {
    op: "input.add",
    id,
    kind: "user",
    text,
    source: "synthetic Gantt CLI fixture",
  };
}

function proposal(id, nodeId, points) {
  return {
    op: "workload.propose",
    id,
    nodeId,
    points,
    rationale: `Synthetic estimate for ${nodeId}`,
  };
}

function confirmation(id, inputId) {
  return { op: "workload.confirm", id, inputId };
}

function setRevisionTime(project, revision, createdAt) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.prepare("UPDATE pm_project_history SET created_at = ? WHERE revision = ?").run(
      createdAt,
      revision,
    );
    if (revision === 1) {
      db.prepare(
        "UPDATE pm_project_meta SET created_at = ?, updated_at = ? WHERE id = 1",
      ).run(createdAt, createdAt);
    } else {
      db.prepare("UPDATE pm_project_meta SET updated_at = ? WHERE id = 1").run(
        createdAt,
      );
    }
  } finally {
    db.close();
  }
}

function initializeProject(
  t,
  {
    prefix = "pm-gantt-cli-project-",
    name = "Synthetic Gantt CLI project",
    objective = "Export a deterministic offline schedule",
    createdAt = "2025-09-01T00:00:00.000Z",
  } = {},
) {
  const project = temporaryProject(t, prefix);
  ProjectStore.initialize(project, validatedProject({ name, objective }));
  setRevisionTime(project, 1, createdAt);
  return project;
}

function applyAt(project, createdAt, changes) {
  const store = new ProjectStore(project);
  let result;
  try {
    result = store.apply(batch(store.info().revision, changes));
  } finally {
    store.close();
  }
  setRevisionTime(project, result.revision, createdAt);
  return result.revision;
}

function confirmWeights(project, createdAt, inputId, estimates) {
  const changes = [userInput(inputId)];
  for (const { id, nodeId, points } of estimates) {
    changes.push(proposal(id, nodeId, points), confirmation(id, inputId));
  }
  return applyAt(project, createdAt, changes);
}

function createBasicProject(t, prefix = "pm-gantt-cli-basic-") {
  const project = initializeProject(t, { prefix });
  applyAt(project, "2025-09-01T01:00:00.000Z", [
    task("BASIC-DONE", "Basic completed task"),
    task("BASIC-PLANNED", "Basic planned task"),
  ]);
  confirmWeights(project, "2025-09-01T02:00:00.000Z", "U-BASIC-WEIGHTS", [
    { id: "W-BASIC-DONE", nodeId: "BASIC-DONE", points: 2 },
    { id: "W-BASIC-PLANNED", nodeId: "BASIC-PLANNED", points: 1 },
  ]);
  applyAt(project, "2025-09-01T12:00:00.000Z", [state("BASIC-DONE", "in_progress")]);
  applyAt(project, "2025-09-02T00:00:00.000Z", [state("BASIC-DONE", "done")]);
  return project;
}

function frozenClockModule(t, generatedAt) {
  const directory = temporaryDirectory(t, "pm-gantt-cli-clock-");
  const path = join(directory, "freeze-date.mjs");
  writeFileSync(
    path,
    `const NativeDate = globalThis.Date;\nconst frozen = ${JSON.stringify(generatedAt)};\nclass FrozenDate extends NativeDate {\n  constructor(...args) {\n    if (args.length === 0) super(frozen);\n    else super(...args);\n  }\n  static now() { return NativeDate.parse(frozen); }\n}\nglobalThis.Date = FrozenDate;\n`,
  );
  return path;
}

function runHtmlCli(args, options = {}) {
  const nodeArgs = [];
  if (options.clock) nodeArgs.push("--import", pathToFileURL(options.clock).href);
  nodeArgs.push(htmlCliPath, ...args);
  return spawnSync(process.execPath, nodeArgs, {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 30000,
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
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

function assertGanttSuccess(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const payload = parseSingleJsonLine(result.stdout);
  assert.deepEqual(Object.keys(payload).sort(), [
    "bytes",
    "calendar",
    "estimated",
    "gitIgnored",
    "out",
    "pointsPerDay",
    "revision",
    "tasks",
    "timeZone",
    "unscheduled",
  ]);
  return payload;
}

function assertPlanSuccess(result) {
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

function assertRepoSuccess(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const payload = parseSingleJsonLine(result.stdout);
  assert.deepEqual(Object.keys(payload).sort(), [
    "bytes",
    "commit",
    "excluded",
    "files",
    "gitIgnored",
    "out",
    "worktree",
  ]);
  return payload;
}

function mode(path) {
  return statSync(path).mode & 0o777;
}

function assertMarkerInFirst512(path, marker = GANTT_MARKER) {
  const prefix = readFileSync(path).subarray(0, 512).toString("utf8");
  assert.ok(prefix.includes(marker), `missing marker ${marker}`);
}

function flattenNodeIds(nodes) {
  const ids = [];
  const pending = [...nodes];
  while (pending.length > 0) {
    const node = pending.pop();
    ids.push(node.id);
    for (const child of node.children) pending.push(child);
  }
  return ids.sort();
}

function captureProject(project) {
  const store = new ProjectStore(project);
  try {
    const tree = store.tree();
    return {
      info: store.info(),
      tree,
      history: store.history({ limit: 50 }),
      progress: store.progress(),
      workloads: flattenNodeIds(tree).map((id) => store.workload(id)),
    };
  } finally {
    store.close();
  }
}

function decodeHtml(value) {
  return value.replace(
    /&(amp|lt|gt|quot|#39|#x[0-9a-f]+|#[0-9]+);/giu,
    (match, entity) => {
      const normalized = entity.toLowerCase();
      if (normalized === "amp") return "&";
      if (normalized === "lt") return "<";
      if (normalized === "gt") return ">";
      if (normalized === "quot") return '"';
      if (normalized === "#39") return "'";
      if (normalized.startsWith("#x")) {
        return String.fromCodePoint(Number.parseInt(normalized.slice(2), 16));
      }
      if (normalized.startsWith("#")) {
        return String.fromCodePoint(Number.parseInt(normalized.slice(1), 10));
      }
      return match;
    },
  );
}

function visibleText(html) {
  return decodeHtml(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " ")
      .replace(/<!--[\s\S]*?-->/gu, " ")
      .replace(/<[^>]+>/gu, " ")
      .replace(/\s+/gu, " ")
      .trim(),
  );
}

function inlineContent(html, tag) {
  const matches = [
    ...html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "giu")),
  ];
  assert.equal(matches.length, 1, `expected one inline ${tag}`);
  return matches[0][1];
}

function parseAttributes(tag) {
  const attributes = Object.create(null);
  const body = tag
    .replace(/^<\/?\s*[^\s/>]+/u, "")
    .replace(/\/?\s*>$/u, "");
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  for (const match of body.matchAll(pattern)) {
    const [, name, doubleQuoted, singleQuoted, bare] = match;
    attributes[name.toLowerCase()] = decodeHtml(
      doubleQuoted ?? singleQuoted ?? bare ?? "",
    );
  }
  return attributes;
}

function sha256Source(value) {
  return `sha256-${createHash("sha256").update(value, "utf8").digest("base64")}`;
}

function isolatedGitEnvironment(home) {
  const config = join(home, "gitconfig");
  writeFileSync(config, "");
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: config,
    LC_ALL: "C",
    LANG: "C",
  };
}

function runGit(fixture, args, options = {}) {
  const result = spawnSync("git", ["-C", fixture.repo, ...args], {
    encoding: "utf8",
    env: { ...fixture.gitEnv, ...(options.env ?? {}) },
    input: options.input,
    timeout: options.timeout ?? 30000,
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, options.status ?? 0, result.stderr);
  return result;
}

function createRepository(t, prefix = "pm-gantt-cli-repo-") {
  const root = temporaryDirectory(t, prefix);
  const home = join(root, "home");
  const repo = join(root, "repository");
  mkdirSync(home);
  mkdirSync(repo);
  const fixture = { root, home, repo, gitEnv: isolatedGitEnvironment(home) };
  runGit(fixture, ["init", "-q"]);
  runGit(fixture, ["config", "user.name", "Synthetic Gantt Tester"]);
  runGit(fixture, ["config", "user.email", "gantt@example.invalid"]);
  writeFileSync(join(repo, "tracked.txt"), "synthetic repository fixture\n");
  runGit(fixture, ["add", "tracked.txt"]);
  runGit(fixture, ["commit", "-q", "-m", "synthetic commit"], {
    env: {
      GIT_AUTHOR_DATE: "2005-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2005-01-01T00:00:00Z",
    },
  });
  fixture.commit = runGit(fixture, ["rev-parse", "HEAD"]).stdout.trim();
  return fixture;
}

test("help lists gantt without project access, malformed syntax and invalid point rates are INVALID_ARGUMENT, and parsing creates no project state", (t) => {
  const project = temporaryProject(t, "pm-gantt-cli-help-");
  const help = runHtmlCli(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stderr, "");
  parseSingleJsonLine(help.stdout);
  assert.match(help.stdout, /gantt/u);

  const commandHelp = runHtmlCli(["gantt", "--help"]);
  assert.equal(commandHelp.status, 0, commandHelp.stderr);
  assert.equal(commandHelp.stderr, "");
  assert.match(commandHelp.stdout, /gantt/u);

  const invalidCases = [
    [],
    ["unknown"],
    ["gantt"],
    ["gantt", "--project"],
    ["gantt", "--project", project, "--project", project],
    ["gantt", "--project", project, "--out"],
    ["gantt", "--project", project, "--root"],
    ["gantt", "--project", project, "--points-per-day"],
    ["gantt", "--project", project, "--points-per-day", "1", "--points-per-day", "2"],
    ["gantt", "--project", project, "--no-details"],
    ["gantt", "--project", project, "extra"],
  ];
  for (const args of invalidCases) assertFailure(runHtmlCli(args), "INVALID_ARGUMENT");

  for (const value of [
    "0",
    "-1",
    "1.2345",
    "1000.001",
    "1001",
    "NaN",
    "Infinity",
    "1e2",
    "+1",
    " 1",
  ]) {
    assertFailure(
      runHtmlCli(["gantt", "--project", project, "--points-per-day", value]),
      "INVALID_ARGUMENT",
    );
  }
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("an uninitialized project returns NOT_INITIALIZED, and a missing --root returns NOT_FOUND, without creating outputs", (t) => {
  const uninitialized = temporaryProject(t, "pm-gantt-cli-uninitialized-");
  const outputDirectory = temporaryDirectory(t, "pm-gantt-cli-uninitialized-out-");
  const output = join(outputDirectory, "gantt.html");
  assertFailure(
    runHtmlCli(["gantt", "--project", uninitialized, "--out", output]),
    "NOT_INITIALIZED",
  );
  assert.equal(existsSync(join(uninitialized, ".pm")), false);
  assert.equal(existsSync(output), false);
  assert.deepEqual(readdirSync(outputDirectory), []);

  const project = createBasicProject(t, "pm-gantt-cli-missing-root-");
  const missing = join(outputDirectory, "missing-root.html");
  assertFailure(
    runHtmlCli([
      "gantt",
      "--project",
      project,
      "--root",
      "DOES-NOT-EXIST",
      "--out",
      missing,
    ]),
    "NOT_FOUND",
  );
  assert.equal(existsSync(missing), false);
  assert.deepEqual(readdirSync(outputDirectory), []);
});

test("default gantt export reports exact metadata, writes mode 0600 with its marker, and leaves database bytes, revision, history, states, progress, and workloads unchanged", (t) => {
  const generatedAt = "2025-09-03T00:00:00.000Z";
  const project = createBasicProject(t, "pm-gantt-cli-default-");
  const output = join(project, ".pm", "gantt.html");
  const dbPath = projectDatabasePath(project);
  const beforeBytes = readFileSync(dbPath);
  const beforeState = captureProject(project);
  const beforeEntries = readdirSync(join(project, ".pm")).sort();

  const payload = assertGanttSuccess(
    runHtmlCli(["gantt", "--project", project, "--continuous"], {
      clock: frozenClockModule(t, generatedAt),
    }),
  );
  assert.equal(payload.out, output);
  assert.equal(payload.revision, beforeState.info.revision);
  assert.equal(payload.tasks, 2);
  assert.equal(payload.estimated, 1);
  assert.equal(payload.unscheduled, 0);
  assert.equal(payload.pointsPerDay, 1);
  assert.equal(payload.calendar, "continuous");
  assert.equal(payload.timeZone, "UTC");
  assert.equal(payload.gitIgnored, null);
  assert.equal(existsSync(output), true);
  assertMarkerInFirst512(output);
  assertPosixMode(mode(output), 0o600);
  const bytes = readFileSync(output);
  assert.equal(payload.bytes, bytes.byteLength);
  const html = bytes.toString("utf8");
  assert.match(html, /<html\b[^>]*\blang=["']zh-CN["']/iu);
  assert.ok(visibleText(html).includes("Basic completed task"));
  assert.ok(visibleText(html).includes("Basic planned task"));

  assert.deepEqual(readFileSync(dbPath), beforeBytes);
  assert.deepEqual(captureProject(project), beforeState);
  assert.deepEqual(readdirSync(join(project, ".pm")).sort(), [
    ...beforeEntries,
    "gantt.html",
  ].sort());
});

test("valid point-rate boundaries are accepted and a relative --out is resolved from the caller cwd", (t) => {
  const generatedAt = "2025-09-03T00:00:00.000Z";
  const project = createBasicProject(t, "pm-gantt-cli-point-boundaries-");
  const caller = temporaryDirectory(t, "pm-gantt-cli-caller-");
  mkdirSync(join(caller, "exports"));

  const minimum = assertGanttSuccess(
    runHtmlCli([
      "gantt",
      "--project",
      project,
      "--points-per-day",
      "0.001",
      "--continuous",
      "--out",
      join("exports", "minimum.html"),
    ], {
      cwd: caller,
      clock: frozenClockModule(t, generatedAt),
    }),
  );
  assert.equal(minimum.pointsPerDay, 0.001);
  assert.equal(minimum.out, join(caller, "exports", "minimum.html"));
  assert.equal(existsSync(minimum.out), true);

  const maximum = assertGanttSuccess(
    runHtmlCli([
      "gantt",
      "--project",
      project,
      "--points-per-day",
      "1000",
      "--continuous",
      "--out",
      join("exports", "maximum.html"),
    ], {
      cwd: caller,
      clock: frozenClockModule(t, generatedAt),
    }),
  );
  assert.equal(maximum.pointsPerDay, 1000);
  assert.equal(maximum.out, join(caller, "exports", "maximum.html"));
  assert.equal(existsSync(maximum.out), true);
  assert.equal(existsSync(join(project, "exports")), false);
});

test("overwrite and atomic-output safety honor only the gantt marker in the first 512 bytes, reject other page markers and unsafe paths, preserve old bytes, and leave no temporary files", (t) => {
  const generatedAt = "2025-09-03T00:00:00.000Z";
  const clock = frozenClockModule(t, generatedAt);
  const project = createBasicProject(t, "pm-gantt-cli-output-safety-");
  const outputRoot = temporaryDirectory(t, "pm-gantt-cli-output-safety-out-");
  const gantt = (out) =>
    runHtmlCli(
      ["gantt", "--project", project, "--continuous", "--out", out],
      { clock },
    );

  const ordinary = join(outputRoot, "ordinary.html");
  const ordinaryBytes = Buffer.from("ordinary user-owned file");
  writeFileSync(ordinary, ordinaryBytes);
  assertFailure(gantt(ordinary), "OUTPUT_EXISTS");
  assert.deepEqual(readFileSync(ordinary), ordinaryBytes);

  const late = join(outputRoot, "late.html");
  const lateBytes = Buffer.concat([Buffer.alloc(512, "x"), Buffer.from(GANTT_MARKER)]);
  writeFileSync(late, lateBytes);
  assertFailure(gantt(late), "OUTPUT_EXISTS");
  assert.deepEqual(readFileSync(late), lateBytes);

  for (const [name, marker] of [["plan.html", PLAN_MARKER], ["repo.html", REPO_MARKER]]) {
    const path = join(outputRoot, name);
    const bytes = Buffer.from(`${marker}\nOTHER-PAGE-BYTES-MUST-STAY`);
    writeFileSync(path, bytes);
    assertFailure(gantt(path), "OUTPUT_EXISTS");
    assert.deepEqual(readFileSync(path), bytes);
  }

  const generated = join(outputRoot, "generated.html");
  writeFileSync(generated, `${"x".repeat(100)}${GANTT_MARKER}\nOLD-GANTT-BYTES`);
  chmodSync(generated, 0o644);
  const replacement = assertGanttSuccess(gantt(generated));
  assertMarkerInFirst512(generated);
  assert.equal(readFileSync(generated, "utf8").includes("OLD-GANTT-BYTES"), false);
  assertPosixMode(mode(generated), 0o600);
  assert.equal(replacement.bytes, readFileSync(generated).byteLength);

  const ganttOwnedBytes = readFileSync(generated);
  assertFailure(
    runHtmlCli(["export", "--project", project, "--out", generated], { clock }),
    "OUTPUT_EXISTS",
  );
  assert.deepEqual(readFileSync(generated), ganttOwnedBytes);

  const repository = createRepository(t, "pm-gantt-cli-cross-repo-");
  assertFailure(
    runHtmlCli(["repo", "--project", repository.repo, "--out", generated], {
      env: repository.gitEnv,
      clock,
    }),
    "OUTPUT_EXISTS",
  );
  assert.deepEqual(readFileSync(generated), ganttOwnedBytes);

  const referent = join(outputRoot, "referent.html");
  writeFileSync(referent, "SYMLINK-REFERENT-UNCHANGED");
  const symbolic = join(outputRoot, "symbolic.html");
  symlinkSync(referent, symbolic);
  assertFailure(gantt(symbolic), "INVALID_ARGUMENT");
  assert.equal(lstatSync(symbolic).isSymbolicLink(), true);
  assert.equal(readFileSync(referent, "utf8"), "SYMLINK-REFERENT-UNCHANGED");

  const directoryTarget = join(outputRoot, "directory.html");
  mkdirSync(directoryTarget);
  assertFailure(gantt(directoryTarget), "INVALID_ARGUMENT");

  const hardOriginal = join(outputRoot, "hard-original.html");
  const hardTarget = join(outputRoot, "hard-target.html");
  const hardBytes = Buffer.from(`${GANTT_MARKER}\nHARD-LINK-BYTES`);
  writeFileSync(hardOriginal, hardBytes);
  linkSync(hardOriginal, hardTarget);
  assert.ok(statSync(hardTarget).nlink > 1);
  assertFailure(gantt(hardTarget), "INVALID_ARGUMENT");
  assert.deepEqual(readFileSync(hardOriginal), hardBytes);
  assert.deepEqual(readFileSync(hardTarget), hardBytes);

  const realParent = join(outputRoot, "real-parent");
  const linkedParent = join(outputRoot, "linked-parent");
  mkdirSync(realParent);
  symlinkSync(realParent, linkedParent, "dir");
  assertFailure(gantt(join(linkedParent, "gantt.html")), "INVALID_ARGUMENT");
  assert.deepEqual(readdirSync(realParent), []);

  const missingParent = join(outputRoot, "missing-parent", "gantt.html");
  assertFailure(gantt(missingParent), "INVALID_ARGUMENT");
  assert.equal(existsSync(dirname(missingParent)), false);

  const temporaryNames = readdirSync(outputRoot).filter((name) => name.includes(".tmp-"));
  assert.deepEqual(temporaryNames, []);
});

test("hostile project and task titles remain escaped text, CSP and fixed-script safety hold, actual versus estimated content is textual, and the complete schedule remains readable without JavaScript", (t) => {
  const generatedAt = "2025-10-11T00:00:00.000Z";
  const hostileProject = "HOSTILE-PROJECT </script><img onerror=x> & text \u202E end";
  const hostileDone = "HOSTILE-DONE </script><img src=x onerror=alert(1)> & **md** [x](https://evil.invalid) \u202E end";
  const hostilePlanned = "HOSTILE-PLANNED control-\u0001-end <b onclick=x>";
  const project = initializeProject(t, {
    prefix: "pm-gantt-cli-hostile-",
    name: hostileProject,
    objective: "Synthetic hostile-title safety fixture",
    createdAt: "2025-10-01T00:00:00.000Z",
  });
  applyAt(project, "2025-10-01T01:00:00.000Z", [
    task("HOSTILE-DONE", hostileDone),
    task("HOSTILE-PLANNED", hostilePlanned),
  ]);
  confirmWeights(project, "2025-10-01T02:00:00.000Z", "U-HOSTILE-WEIGHTS", [
    { id: "W-HOSTILE-DONE", nodeId: "HOSTILE-DONE", points: 5 },
    { id: "W-HOSTILE-PLANNED", nodeId: "HOSTILE-PLANNED", points: 1 },
  ]);
  applyAt(project, "2025-10-02T00:00:00.000Z", [state("HOSTILE-DONE", "in_progress")]);
  applyAt(project, "2025-10-03T00:00:00.000Z", [state("HOSTILE-DONE", "done")]);

  const output = join(temporaryDirectory(t, "pm-gantt-cli-hostile-out-"), "gantt.html");
  const payload = assertGanttSuccess(
    runHtmlCli(
      ["gantt", "--project", project, "--continuous", "--out", output],
      {
        clock: frozenClockModule(t, generatedAt),
      },
    ),
  );
  const html = readFileSync(output, "utf8");
  assert.equal(payload.bytes, Buffer.byteLength(html, "utf8"));
  assert.equal((html.match(/<script\b/giu) ?? []).length, 1);
  assert.equal((html.match(/<\/script>/giu) ?? []).length, 1);
  assert.equal((html.match(/<style\b/giu) ?? []).length, 1);
  assert.equal((html.match(/<\/style>/giu) ?? []).length, 1);
  assert.equal((html.match(/<img\b/giu) ?? []).length, 0);
  assert.equal(html.includes("\u0001"), false);
  assert.ok(html.includes("�") || html.includes("&#xfffd;") || html.includes("&#65533;"));
  assert.match(html, /<bdi\b/iu);

  const text = visibleText(html);
  for (const sentinel of ["HOSTILE-PROJECT", "HOSTILE-DONE", "HOSTILE-PLANNED"]) {
    assert.ok(text.includes(sentinel));
  }
  assert.match(text, /\*\*md\*\*/u);
  assert.match(text, /\[x\]\(https:\/\/evil\.invalid\)/u);
  assert.match(text, /实际/u);
  assert.match(text, /估算/u);
  assert.match(text, /开始/u);
  assert.match(text, /结束/u);
  assert.match(text, /串行估算/u);

  const style = inlineContent(html, "style");
  const script = inlineContent(html, "script");
  for (const sentinel of ["HOSTILE-PROJECT", "HOSTILE-DONE", "HOSTILE-PLANNED"]) {
    assert.equal(script.includes(sentinel), false, "fixed script contains project data");
  }
  assert.doesNotMatch(
    script,
    /\binnerHTML\b|\beval\s*\(|\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bsendBeacon\b|\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b/iu,
  );
  assert.match(style, /prefers-color-scheme\s*:\s*dark/iu);
  assert.match(style, /@media\s+print/iu);
  assert.match(style, /:focus-visible|:focus\b/iu);
  assert.match(style, /overflow-x\s*:\s*(?:auto|scroll)/iu);
  assert.match(style, /position\s*:\s*sticky/iu);
  assert.match(style, /dashed|stroke-dasharray/iu);

  const metaTags = html.match(/<meta\b[^>]*>/giu) ?? [];
  const cspTag = metaTags.find((tag) => {
    const attributes = parseAttributes(tag);
    return attributes["http-equiv"]?.toLowerCase() === "content-security-policy";
  });
  assert.ok(cspTag, "missing CSP meta tag");
  const csp = parseAttributes(cspTag).content;
  assert.match(csp, /(?:^|;)\s*default-src\s+'none'(?:\s*;|$)/u);
  assert.ok(csp.includes(`'${sha256Source(style)}'`));
  assert.ok(csp.includes(`'${sha256Source(script)}'`));
  assert.equal(csp.includes("unsafe-inline"), false);

  assert.doesNotMatch(html, /<[A-Za-z][^>]*\sstyle\s*=/u);
  assert.doesNotMatch(html, /<[A-Za-z][^>]*\son[A-Za-z]+\s*=/u);
  assert.equal((html.match(/<(?:form|iframe|img|link|object|embed|audio|video|source)\b/giu) ?? []).length, 0);
  for (const anchor of html.match(/<a\b[^>]*>/giu) ?? []) {
    const href = parseAttributes(anchor).href ?? "";
    assert.doesNotMatch(href, /^(?:https?:)?\/\//iu);
  }
  assert.match(html, /<html\b[^>]*\blang=["']zh-CN["']/iu);
  assert.ok(metaTags.some((tag) => parseAttributes(tag).name?.toLowerCase() === "viewport"));
  assert.match(html, /aria-live\s*=/iu);

  const noScript = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ");
  const noScriptText = visibleText(noScript);
  for (const sentinel of [
    "HOSTILE-PROJECT",
    "HOSTILE-DONE",
    "HOSTILE-PLANNED",
    "实际",
    "估算",
    "开始",
    "结束",
    "搜索",
    "状态",
    "未完成",
    "展开",
    "收起",
    "清除",
  ]) {
    assert.ok(noScriptText.includes(sentinel), `no-JavaScript text omitted ${sentinel}`);
  }
});

test("fixed project state and generation time produce byte-identical pages without mutating the database", (t) => {
  const generatedAt = "2025-11-03T04:05:06.000Z";
  const project = createBasicProject(t, "pm-gantt-cli-deterministic-");
  const directory = temporaryDirectory(t, "pm-gantt-cli-deterministic-out-");
  const first = join(directory, "first.html");
  const second = join(directory, "second.html");
  const dbPath = projectDatabasePath(project);
  const beforeBytes = readFileSync(dbPath);
  const beforeState = captureProject(project);

  const firstPayload = assertGanttSuccess(
    runHtmlCli(
      ["gantt", "--project", project, "--continuous", "--out", first],
      {
        clock: frozenClockModule(t, generatedAt),
      },
    ),
  );
  const secondPayload = assertGanttSuccess(
    runHtmlCli(
      ["gantt", "--project", project, "--continuous", "--out", second],
      {
        clock: frozenClockModule(t, generatedAt),
      },
    ),
  );
  assert.deepEqual(readFileSync(first), readFileSync(second));
  assert.equal(firstPayload.bytes, secondPayload.bytes);
  assert.equal(firstPayload.revision, secondPayload.revision);
  assert.equal(firstPayload.tasks, secondPayload.tasks);
  assert.equal(firstPayload.estimated, secondPayload.estimated);
  assert.equal(firstPayload.unscheduled, secondPayload.unscheduled);
  assert.equal(firstPayload.pointsPerDay, secondPayload.pointsPerDay);
  assert.equal(firstPayload.calendar, secondPayload.calendar);
  assert.equal(firstPayload.timeZone, secondPayload.timeZone);
  assert.deepEqual(readFileSync(dbPath), beforeBytes);
  assert.deepEqual(captureProject(project), beforeState);
});

test("the existing export command retains its exact JSON shape and renderer bytes", (t) => {
  const generatedAt = "2025-12-01T02:03:04.000Z";
  const project = createBasicProject(t, "pm-gantt-cli-export-regression-");
  const output = join(temporaryDirectory(t, "pm-gantt-cli-export-out-"), "plan.html");
  const store = new ProjectStore(project);
  let snapshot;
  try {
    snapshot = store.snapshot();
  } finally {
    store.close();
  }
  const expected = renderPlanHtml(snapshot, { details: true, generatedAt });

  const payload = assertPlanSuccess(
    runHtmlCli(["export", "--project", project, "--out", output], {
      clock: frozenClockModule(t, generatedAt),
    }),
  );
  assert.equal(payload.out, output);
  assert.equal(payload.revision, snapshot.project.revision);
  assert.equal(payload.nodes, 2);
  assert.equal(payload.details, true);
  assert.equal(payload.gitIgnored, null);
  assert.equal(readFileSync(output, "utf8"), expected);
  assert.equal(payload.bytes, Buffer.byteLength(expected, "utf8"));
  assertMarkerInFirst512(output, PLAN_MARKER);
});

test("the existing repo command retains its exact JSON shape and renderer bytes", (t) => {
  const generatedAt = "2025-12-02T03:04:05.000Z";
  const fixture = createRepository(t, "pm-gantt-cli-repo-regression-");
  mkdirSync(join(fixture.repo, ".pm"));
  const output = join(fixture.repo, ".pm", "repo.html");
  const snapshot = readRepoSnapshot({
    projectDir: fixture.repo,
    ref: undefined,
    exclude: [],
    worktree: false,
  });
  const expected = renderRepoHtml(snapshot, { generatedAt });

  const payload = assertRepoSuccess(
    runHtmlCli(["repo", "--project", fixture.repo], {
      env: fixture.gitEnv,
      clock: frozenClockModule(t, generatedAt),
    }),
  );
  assert.equal(payload.out, output);
  assert.equal(payload.commit, fixture.commit);
  assert.equal(payload.files, 1);
  assert.equal(payload.excluded, 0);
  assert.equal(payload.worktree, null);
  assert.equal(payload.gitIgnored, false);
  assert.equal(readFileSync(output, "utf8"), expected);
  assert.equal(payload.bytes, Buffer.byteLength(expected, "utf8"));
  assertMarkerInFirst512(output, REPO_MARKER);
});
