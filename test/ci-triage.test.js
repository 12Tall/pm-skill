import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "scripts", "ci-triage.js");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pm-ci-triage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    tap: join(root, "tests.tap"),
    baseline: join(root, "baseline.json"),
    markdown: join(root, "triage.md"),
    json: join(root, "triage.json"),
  };
}

function baseline(entries = []) {
  return { version: 1, entries };
}

function run(paths, extra = []) {
  return spawnSync(
    process.execPath,
    [
      CLI,
      "--tap", paths.tap,
      "--platform", "linux",
      "--node", "22.13.0",
      "--baseline", paths.baseline,
      "--markdown", paths.markdown,
      "--json", paths.json,
      ...extra,
    ],
    { encoding: "utf8", shell: false },
  );
}

function writeInputs(paths, tap, entries = []) {
  writeFileSync(paths.tap, tap);
  writeFileSync(paths.baseline, `${JSON.stringify(baseline(entries))}\n`);
}

test("T1-T2 parses only top-level TAP, skips directives, YAML details, and file failures", (t) => {
  const paths = fixture(t);
  writeInputs(paths, `TAP version 13
not ok 1 - nested assertion
  ---
  location: 'C:\\work\\repo\\test\\unit.test.js:12:7'
  message: |-
    first message
    later detail
  error: 'later error'
  code: 'ERR_ASSERTION'
  ...
    not ok 99 - ignored child
ok 2 - omitted case # SKIP no bundle
not ok 3 - test/file-level.test.js
  ---
  location: '/repo/test/file-level.test.js:40:2'
  error: 'suite failed'
  code: 'ERR_TEST_FAILURE'
  ...
# tests 3
# pass 0
# fail 2
# skipped 1
`);

  const result = run(paths);
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(readFileSync(paths.json, "utf8"));
  assert.deepEqual(report.counts, { tests: 3, pass: 0, fail: 2, skipped: 1 });
  assert.deepEqual(report.new, [
    {
      file: "test/unit.test.js",
      line: 12,
      name: "nested assertion",
      code: "ERR_ASSERTION",
      message: "first message",
    },
    {
      file: "test/file-level.test.js",
      line: null,
      name: "test/file-level.test.js",
      code: "ERR_TEST_FAILURE",
      message: "suite failed",
    },
  ]);
});

test("T3 marks TAP without a tests summary incomplete and exits 2 before new failures", (t) => {
  const paths = fixture(t);
  writeInputs(paths, `not ok 1 - new failure
  ---
  location: '/repo/test/new.test.js:3:1'
  code: 'ERR_TEST_FAILURE'
  error: 'boom'
  ...
`);

  const result = run(paths);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(JSON.parse(readFileSync(paths.json, "utf8")).incomplete, true);
});

test("T4-T6 matches platform and Node major, classifies all groups, and exits 0", (t) => {
  const paths = fixture(t);
  const entries = [
    {
      file: "test/known.test.js",
      name: "known case",
      platforms: ["linux"],
      node: ["22", "26"],
      status: "known",
      reason: "tracked",
    },
    {
      file: "test/flaky.test.js",
      name: "flaky case",
      platforms: ["linux", "darwin"],
      node: "*",
      status: "flaky",
      reason: "timing",
    },
    {
      file: "test/stale.test.js",
      name: "stale case",
      platforms: ["linux"],
      node: ["22"],
      status: "known",
      reason: "remove after review",
    },
    {
      file: "test/other.test.js",
      name: "other platform",
      platforms: ["darwin"],
      node: "*",
      status: "known",
      reason: "not applicable",
    },
  ];
  writeInputs(paths, `not ok 1 - known case
  ---
  location: '/repo/test/known.test.js:4:2'
  error: 'known'
  code: 'ERR_KNOWN'
  ...
not ok 2 - flaky case
  ---
  location: '/repo/test/flaky.test.js:8:2'
  error: 'flaky'
  code: 'ERR_FLAKY'
  ...
# tests 2
# pass 0
# fail 2
# skipped 0
`, entries);

  const result = run(paths);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(readFileSync(paths.json, "utf8"));
  assert.deepEqual(report.new, []);
  assert.equal(report.known[0].reason, "tracked");
  assert.equal(report.flaky[0].reason, "timing");
  assert.deepEqual(report.stale.map((entry) => entry.name), ["stale case"]);
});

test("T6 exits 1 for an unmatched complete failure", (t) => {
  const paths = fixture(t);
  writeInputs(paths, `not ok 1 - unseen
  ---
  location: '/repo/test/unseen.test.js:1:1'
  error: 'new'
  code: 'ERR_NEW'
  ...
# tests 1
# pass 0
# fail 1
# skipped 0
`);
  assert.equal(run(paths).status, 1);
});

test("T7 writes the specified JSON shape and Markdown tables with a 160-point message", (t) => {
  const paths = fixture(t);
  const message = "界".repeat(170);
  writeInputs(paths, `not ok 1 - long message
  ---
  location: '/repo/test/long.test.js:9:3'
  error: '${message}'
  code: 'ERR_LONG'
  ...
# tests 1
# pass 0
# fail 1
# skipped 0
`);

  const result = run(paths);
  assert.equal(result.status, 1);
  const report = JSON.parse(readFileSync(paths.json, "utf8"));
  assert.deepEqual(Object.keys(report), [
    "platform", "node", "incomplete", "counts", "new", "known", "flaky", "stale",
  ]);
  assert.equal(report.new[0].message, message);
  const markdown = readFileSync(paths.markdown, "utf8");
  assert.match(markdown, /\| platform \| node \| incomplete \|/u);
  assert.match(markdown, /## New failures/u);
  assert.match(markdown, /## Known failures/u);
  assert.match(markdown, /## Flaky failures/u);
  assert.match(markdown, /## Stale baseline entries/u);
  const rendered = /\| test\/long\.test\.js:9 \| long message \| ERR_LONG \| (.*) \|/u.exec(markdown)[1];
  assert.equal([...rendered].length, 160);
  assert.equal(rendered.endsWith("…"), true);
});

test("T8 reports argument and baseline errors as one JSON stderr line with exit 64", (t) => {
  const paths = fixture(t);
  writeInputs(paths, "# tests 0\n# pass 0\n# fail 0\n# skipped 0\n");
  const missing = spawnSync(process.execPath, [CLI, "--tap", paths.tap], {
    encoding: "utf8",
    shell: false,
  });
  assert.equal(missing.status, 64);
  assert.equal(missing.stdout, "");
  assert.equal(missing.stderr.trim().split("\n").length, 1);
  assert.deepEqual(JSON.parse(missing.stderr), {
    error: { code: "INVALID_ARGUMENT", message: "--platform is required" },
  });

  writeFileSync(paths.baseline, "not json\n");
  const malformed = run(paths);
  assert.equal(malformed.status, 64);
  assert.equal(JSON.parse(malformed.stderr).error.code, "INVALID_ARGUMENT");
});

test("Windows TAP escapes backslashes in names and locations; both normalize to test/x and match the baseline", (t) => {
  const paths = fixture(t);
  const tap = [
    "TAP version 13",
    "not ok 1 - test\\\\journey.test.js",
    "  ---",
    "  location: 'D:\\\\a\\\\repo\\\\test\\\\journey.test.js:1:1'",
    "  error: 'test failed'",
    "  ...",
    "not ok 2 - a \\# hash case",
    "  ---",
    "  location: 'D:\\\\a\\\\repo\\\\test\\\\unit.test.js:9:1'",
    "  code: 'ERR_ASSERTION'",
    "  ...",
    "1..2",
    "# tests 2",
    "# pass 0",
    "# fail 2",
    "# skipped 0",
    "",
  ].join("\n");
  writeInputs(paths, tap, [
    { file: "test/journey.test.js", name: "test/journey.test.js", platforms: ["linux"], node: "*", status: "known", reason: "needs bundle" },
  ]);
  const result = run(paths);
  const report = JSON.parse(readFileSync(paths.json, "utf8"));
  assert.deepEqual(report.known.map((entry) => [entry.file, entry.name]), [["test/journey.test.js", "test/journey.test.js"]]);
  assert.deepEqual(report.new.map((entry) => [entry.file, entry.line, entry.name]), [["test/unit.test.js", 9, "a # hash case"]]);
  assert.equal(result.status, 1);
});

test("location keeps the whole path after the last test/ segment, not a substring like contest/", (t) => {
  const paths = fixture(t);
  writeInputs(paths, [
    "not ok 1 - nested dir",
    "  ---",
    "  location: '/repo/test/contest/x.test.js:12:7'",
    "  ...",
    "# tests 1", "# pass 0", "# fail 1", "# skipped 0", "",
  ].join("\n"));
  run(paths);
  const report = JSON.parse(readFileSync(paths.json, "utf8"));
  assert.deepEqual(report.new.map((entry) => [entry.file, entry.line]), [["test/contest/x.test.js", 12]]);
});

test("only YAML keys at the block's own indentation count; block-scalar text cannot fake fields", (t) => {
  const paths = fixture(t);
  writeInputs(paths, [
    "not ok 1 - fake fields in message",
    "  ---",
    "  error: |-",
    "    location: '/fake/test/fake.test.js:1:1'",
    "    code: 'FAKE'",
    "  location: '/repo/test/real.test.js:5:1'",
    "  code: 'ERR_ASSERTION'",
    "  ...",
    "# tests 1", "# pass 0", "# fail 1", "# skipped 0", "",
  ].join("\n"));
  run(paths);
  const report = JSON.parse(readFileSync(paths.json, "utf8"));
  assert.deepEqual(report.new.map((entry) => [entry.file, entry.line, entry.code, entry.message]), [["test/real.test.js", 5, "ERR_ASSERTION", "location: '/fake/test/fake.test.js:1:1'"]]);
});

test("a --- or ... inside block-scalar text neither restarts nor ends the YAML block", (t) => {
  const paths = fixture(t);
  writeInputs(paths, [
    "not ok 1 - scalar marker",
    "  ---",
    "  error: |-",
    "    ---",
    "    location: '/fake/test/fake.test.js:1:1'",
    "    ...",
    "    code: 'FAKE'",
    "  location: '/repo/test/real.test.js:5:1'",
    "  code: 'ERR_ASSERTION'",
    "  ...",
    "# tests 1", "# pass 0", "# fail 1", "# skipped 0", "",
  ].join("\n"));
  run(paths);
  const report = JSON.parse(readFileSync(paths.json, "utf8"));
  assert.deepEqual(report.new.map((entry) => [entry.file, entry.line, entry.code]), [["test/real.test.js", 5, "ERR_ASSERTION"]]);
});
