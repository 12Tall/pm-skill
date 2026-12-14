import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";

import { JOURNEY_FILES, planFullRun } from "../scripts/test-full.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "scripts", "test-full.js");
const JOURNEY_ROOT_KEY = ["PM", "JOURNEY", "ROOT"].join("_");
const EXPECTED_JOURNEYS = [
  "test/runtime-onboarding-journey-acceptance.test.js",
  "test/runtime-onboarding-journey.test.js",
  "test/skill-journey-acceptance.test.js",
  "test/skill-journey-boundaries-acceptance.test.js",
  "test/skill-journey-boundaries.test.js",
];

function temporary(t, prefix = "pm-test-full-test-") {
  const path = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function run(args, options = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...options.env },
    shell: false,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
}

function assertArgumentError(result) {
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, "");
  const lines = result.stderr.trim().split("\n");
  assert.equal(lines.length, 1);
  const value = JSON.parse(lines[0]);
  assert.equal(value.error.code, "INVALID_ARGUMENT");
  assert.equal(typeof value.error.message, "string");
}

function independentFiles(root, directory, prefix) {
  const path = join(root, directory);
  if (!existsSync(path)) return [];
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.js"))
    .map((entry) => `${prefix}${entry.name}`)
    .sort();
}

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, shell: false, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
}

function writeSyntheticTest(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `import test from "node:test";\nimport assert from "node:assert/strict";\n${body}\n`);
}

function syntheticRepository(t) {
  const root = temporary(t, "pm-test-full-repo-");
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "test", "fixtures"), { recursive: true });
  cpSync(join(ROOT, "scripts", "test-full.js"), join(root, "scripts", "test-full.js"));
  cpSync(join(ROOT, "scripts", "ci-triage.js"), join(root, "scripts", "ci-triage.js"));
  writeFileSync(join(root, "test", "fixtures", "ci-known-failures.json"), '{"version":1,"entries":[]}\n');
  writeFileSync(join(root, "package.json"), '{"type":"module","private":true}\n');
  writeSyntheticTest(join(root, "test", "one.test.js"), 'test("one", () => assert.equal(1, 1));');
  writeSyntheticTest(join(root, "test", "two.test.js"), 'test("two", () => assert.equal(2, 2));');
  for (const file of EXPECTED_JOURNEYS) {
    writeSyntheticTest(join(root, file), `
const bundle = process.env.PM_SKILL_BUNDLE;
const journey = process.env[${JSON.stringify(JOURNEY_ROOT_KEY)}];
test(${JSON.stringify(basename(file))}, () => {
  assert.equal(resolve(bundle), bundle);
  assert.equal(resolve(journey), journey);
  assert.equal(existsSync(journey), false);
  assert.match(basename(journey), / /u);
  assert.match(basename(journey), /旅程/u);
});
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";`);
  }
  git(root, ["init", "--quiet"]);
  git(root, ["add", "--all"]);
  return { root, cli: join(root, "scripts", "test-full.js") };
}

function runSynthetic(repository, args = []) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [repository.cli, ...args], {
    cwd: repository.root,
    env,
    shell: false,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
}

test("F1 JOURNEY_FILES is exact and covers every configured journey suite", () => {
  assert.deepEqual(JOURNEY_FILES, EXPECTED_JOURNEYS);
  for (const file of JOURNEY_FILES) assert.equal(existsSync(join(ROOT, file)), true, file);
  const mentions = independentFiles(ROOT, "test", "test/")
    .filter((file) => readFileSync(join(ROOT, file), "utf8").includes(JOURNEY_ROOT_KEY))
    .filter((file) => file !== "test/test-entrypoints-acceptance.test.js");
  assert.deepEqual(mentions, EXPECTED_JOURNEYS);
});

test("F2 planFullRun discovers sorted suite files without journey overlap", () => {
  const plan = planFullRun(ROOT);
  const all = [
    ...independentFiles(ROOT, "test", "test/"),
    ...independentFiles(ROOT, join("test", "evolved"), "test/evolved/"),
  ].sort();
  const journeys = new Set(EXPECTED_JOURNEYS);
  assert.deepEqual(plan, {
    suiteFiles: all.filter((file) => !journeys.has(file)),
    journeyFiles: EXPECTED_JOURNEYS,
  });
  assert.equal(plan.suiteFiles.some((file) => journeys.has(file)), false);
});

test("F3 --list prints the plan and creates no work directory", (t) => {
  const temp = temporary(t, "pm-test-full-list-");
  const result = run(["--list"], { env: { TMPDIR: temp, TMP: temp, TEMP: temp } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const value = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(value), ["node", "platform", "suiteFiles", "journeyFiles"]);
  assert.equal(value.node, process.version);
  assert.equal(value.platform, process.platform);
  assert.deepEqual(value, { node: process.version, platform: process.platform, ...planFullRun(ROOT) });
  assert.deepEqual(readdirSync(temp), []);
});

test("F4 invalid options and work directories exit 2 with JSON", (t) => {
  assertArgumentError(run(["--unknown"]));
  assertArgumentError(run(["--keep", "--keep"]));
  assertArgumentError(run(["--phase"]));
  assertArgumentError(run(["--tap", join(tmpdir(), "unused.tap")]));

  const parent = temporary(t, "pm-test-full-work-errors-");
  assertArgumentError(run(["--phase", "suite", "--work", join(parent, "missing")]));
  const nonempty = join(parent, "nonempty");
  mkdirSync(nonempty);
  writeFileSync(join(nonempty, "file"), "x");
  assertArgumentError(run(["--phase", "suite", "--work", nonempty]));
  const target = join(parent, "target");
  const link = join(parent, "link");
  mkdirSync(target);
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  assertArgumentError(run(["--phase", "suite", "--work", link]));
  // A trailing separator makes lstat follow the link; it must still be rejected.
  for (const suffix of ["/", process.platform === "win32" ? "\\" : "/."]) {
    assertArgumentError(run(["--phase", "suite", "--work", `${link}${suffix}`]));
  }
  assert.deepEqual(readdirSync(target), []);
});

test("F5 synthetic full run cleans success and keeps a new failure", (t) => {
  const repository = syntheticRepository(t);
  const passing = runSynthetic(repository);
  assert.equal(passing.status, 0, `${passing.stderr}\n${passing.stdout}`);
  const passed = JSON.parse(passing.stdout);
  assert.equal(passed.ok, true);
  assert.equal(passed.phases.length, 6);
  assert.equal(existsSync(passed.work), false);
  assert.equal(passed.phases.every((phase) => phase.ok && phase.new === 0), true);

  writeSyntheticTest(
    join(repository.root, "test", "new-failure.test.js"),
    'test("new failure", () => assert.equal(1, 2));',
  );
  const failing = runSynthetic(repository);
  assert.equal(failing.status, 1, failing.stderr);
  const failed = JSON.parse(failing.stdout);
  assert.equal(failed.ok, false);
  assert.equal(existsSync(failed.work), true);
  assert.ok(failed.phases[0].new >= 1);
  assert.equal(existsSync(failed.phases[0].tap), true);
  rmSync(failed.work, { recursive: true, force: true });
});

test("F6 --phase suite --tap copies bytes identical to suite.tap", (t) => {
  const repository = syntheticRepository(t);
  const work = temporary(t, "pm-test-full-explicit-work-");
  const tap = join(temporary(t, "pm-test-full-copy-"), "tests.tap");
  const result = runSynthetic(repository, ["--phase", "suite", "--work", work, "--tap", tap]);
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.phases.length, 1);
  assert.deepEqual(readFileSync(tap), readFileSync(summary.phases[0].tap));
});

test("F7 workflow uses both phases and the baseline has no journey entries", () => {
  const workflow = readFileSync(join(ROOT, ".github", "workflows", "ci-matrix.yml"), "utf8");
  assert.match(workflow, /scripts\/test-full\.js --phase suite --tap tests\.tap/u);
  assert.match(workflow, /if: \$\{\{ !cancelled\(\) && steps\.journeys\.outputs\.run == 'true' \}\}/u);
  assert.match(workflow, /scripts\/test-full\.js --phase journeys/u);
  const macLine = 'if [ "$RUNNER_OS" = "macOS" ]; then export TMPDIR="$RUNNER_TEMP/"; fi';
  assert.ok(workflow.split(macLine).length >= 3);
  const baseline = JSON.parse(readFileSync(join(ROOT, "test", "fixtures", "ci-known-failures.json"), "utf8"));
  assert.equal(baseline.entries.some((entry) => EXPECTED_JOURNEYS.includes(entry.file)), false);
});

test("F8 a removed work directory is reported as null, as are its TAP paths", (t) => {
  const repository = syntheticRepository(t);
  const passing = runSynthetic(repository);
  assert.equal(passing.status, 0, `${passing.stderr}\n${passing.stdout}`);
  const passed = JSON.parse(passing.stdout);
  assert.equal(passed.ok, true);
  assert.equal(passed.work, null);
  assert.deepEqual(passed.phases.map((phase) => phase.tap), passed.phases.map(() => null));

  const kept = runSynthetic(repository, ["--keep"]);
  assert.equal(kept.status, 0, kept.stderr);
  const keptSummary = JSON.parse(kept.stdout);
  assert.equal(typeof keptSummary.work, "string");
  assert.equal(existsSync(keptSummary.work), true);
  assert.equal(keptSummary.phases.every((phase) => existsSync(phase.tap)), true);
  rmSync(keptSummary.work, { recursive: true, force: true });
});
