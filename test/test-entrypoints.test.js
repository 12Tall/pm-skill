import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const packagePath = fileURLToPath(new URL("../package.json", import.meta.url));
const packageJson = JSON.parse(readFileSync(packagePath, "utf8"));

const DEFAULT_FILES = [
  "test/acceptance.test.js",
  "test/implementation.test.js",
  "test/project-acceptance.test.js",
  "test/project-store.test.js",
  "test/workload-acceptance.test.js",
  "test/workload.test.js",
  "test/node-compatibility-acceptance.test.js",
  "test/node-compatibility.test.js",
  "test/evidence-inventory-acceptance.test.js",
  "test/evidence-inventory.test.js",
  "test/test-entrypoints.test.js",
  "test/test-portability.test.js",
];

const ENTRYPOINT_FILES = [
  "test/test-entrypoints.test.js",
  "test/test-entrypoints-acceptance.test.js",
];

const JOURNEY_FILES = ["test/skill-journey-acceptance.test.js"];
const NODE_TEST_PREFIX = ["node", "--test", "--test-reporter=tap"];

function commandArgv(script) {
  assert.equal(typeof script, "string");
  assert.doesNotMatch(
    script,
    /["'`$*?\[\]{}();&|<>\\]/,
    "test scripts must remain literal argv without shell expansion or discovery syntax",
  );
  return script.split(" ");
}

function selectedFiles(script) {
  const argv = commandArgv(script);
  assert.deepEqual(argv.slice(0, NODE_TEST_PREFIX.length), NODE_TEST_PREFIX);
  return argv.slice(NODE_TEST_PREFIX.length);
}

test("package metadata is unchanged apart from the frozen scripts", () => {
  const { scripts, ...metadata } = packageJson;
  assert.deepEqual(metadata, {
    name: "pm-skill",
    version: "0.12.0",
    private: true,
    type: "module",
    engines: { node: ">=22.13.0" },
    pi: {
      extensions: ["./hosts/pi/pmp-extension.js"],
      skills: ["./SKILL.md"],
    },
  });
  assert.deepEqual(Object.keys(scripts).sort(), [
    "test",
    "test:affected",
    "test:entrypoints",
    "test:journey",
  ]);
  assert.equal(scripts["test:affected"], "node scripts/test-affected.js --run");
});

test("default entrypoint is the fixed accepted regression set plus this self-test", () => {
  assert.deepEqual(selectedFiles(packageJson.scripts.test), DEFAULT_FILES);
  assert.equal(new Set(DEFAULT_FILES).size, DEFAULT_FILES.length);
});

test("default entrypoint cannot expand from journey environment or test discovery", () => {
  const excluded = [
    "test/skill-journey-acceptance.test.js",
    "test/test-entrypoints-acceptance.test.js",
    "test/unaccepted-candidate.test.js",
  ];
  const selectedWithoutJourneyConfiguration = selectedFiles(packageJson.scripts.test);
  const selectedWithJourneyConfiguration = selectedFiles(packageJson.scripts.test);

  assert.deepEqual(selectedWithJourneyConfiguration, selectedWithoutJourneyConfiguration);
  for (const path of excluded) {
    assert.equal(selectedWithJourneyConfiguration.includes(path), false);
  }
  assert.equal(selectedWithJourneyConfiguration.some((path) => path === "test"), false);
});

test("entrypoint acceptance script explicitly selects only its two files", () => {
  assert.deepEqual(
    selectedFiles(packageJson.scripts["test:entrypoints"]),
    ENTRYPOINT_FILES,
  );
});

test("journey script explicitly selects only the configured journey file", () => {
  assert.deepEqual(selectedFiles(packageJson.scripts["test:journey"]), JOURNEY_FILES);
});
