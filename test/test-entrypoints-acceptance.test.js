import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SYNTHETIC = "SYNTHETIC TEST ONLY";
const REMOVED_ENV_KEYS = [
  "NODE_OPTIONS",
  "NODE_NO_WARNINGS",
  "NODE_REDIRECT_WARNINGS",
  "NODE_PENDING_DEPRECATION",
];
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
const EXTRA_FILE = "test/unaccepted-candidate.test.js";
const ALL_SENTINELS = [
  ...new Set([...DEFAULT_FILES, ...ENTRYPOINT_FILES, ...JOURNEY_FILES, EXTRA_FILE]),
];

function scriptArgv(name) {
  const script = packageJson.scripts?.[name];
  assert.equal(typeof script, "string", `${name} must be a string script`);
  assert.doesNotMatch(script, /[\t\n\r"'`$*?\[\]{}();&|<>\\]/);
  const argv = script.split(" ");
  assert.deepEqual(argv.slice(0, 3), ["node", "--test", "--test-reporter=tap"]);
  assert.equal(argv.every((value) => value.length > 0), true);
  return argv;
}

function markerName(path) {
  return `${ALL_SENTINELS.indexOf(path).toString().padStart(2, "0")}-${basename(path)}.marker`;
}

function makeFixture(t, label) {
  const root = mkdtempSync(join(tmpdir(), `pm-entrypoints-${label}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const markers = join(root, "markers");
  mkdirSync(markers);
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({ name: "synthetic-entrypoint-fixture", private: true, type: "module" }, null, 2)}\n`,
  );

  for (const path of ALL_SENTINELS) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    const marker = join(markers, markerName(path));
    writeFileSync(
      target,
      `import { writeFileSync } from "node:fs";\n` +
        `writeFileSync(${JSON.stringify(marker)}, ${JSON.stringify(`${SYNTHETIC}: ${path}\n`)}, { flag: "wx" });\n`,
    );
  }
  return { root, markers };
}

function cleanEnvironment(overrides) {
  const env = { ...process.env };
  for (const key of REMOVED_ENV_KEYS) delete env[key];
  delete env.PM_SKILL_BUNDLE;
  delete env.PM_JOURNEY_ROOT;
  return { ...env, ...overrides };
}

function runSyntheticSelection(t, scriptName, expectedFiles, environment = {}) {
  const fixture = makeFixture(t, scriptName.replace(/[^a-z]+/gi, "-"));
  const argv = scriptArgv(scriptName);
  for (const path of argv.slice(3)) {
    const result = spawnSync(process.execPath, [path], {
      cwd: fixture.root,
      env: cleanEnvironment(environment),
      encoding: "buffer",
      timeout: 20_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0, Buffer.from(result.stderr ?? []).toString("utf8"));
  }

  const actualMarkers = readdirSync(fixture.markers).sort();
  const expectedMarkers = expectedFiles.map(markerName).sort();
  assert.deepEqual(actualMarkers, expectedMarkers);
  for (const path of expectedFiles) {
    assert.equal(existsSync(join(fixture.markers, markerName(path))), true);
  }
}

test("package exposes frozen Node/TAP entrypoints and the affected-test entrypoint", () => {
  const { scripts, ...metadata } = packageJson;
  assert.deepEqual(metadata, {
    name: "pm-skill",
    version: "0.13.0",
    private: true,
    type: "module",
    engines: { node: ">=22.13.0" },
    pi: {
      extensions: ["./hosts/pi/pmp-extension.js"],
      skills: ["./SKILL.md"],
    },
  });
  assert.deepEqual(Object.keys(scripts).sort(), ["test", "test:affected", "test:entrypoints", "test:journey"]);
  assert.equal(scripts["test:affected"], "node scripts/test-affected.js --run");
  assert.deepEqual(scriptArgv("test").slice(3), DEFAULT_FILES);
  assert.deepEqual(scriptArgv("test:entrypoints").slice(3), ENTRYPOINT_FILES);
  assert.deepEqual(scriptArgv("test:journey").slice(3), JOURNEY_FILES);
});

test("default runtime selection is fixed when journey variables are absent", (t) => {
  runSyntheticSelection(t, "test", DEFAULT_FILES);
});

test("default runtime selection is unchanged when journey variables are supplied", (t) => {
  const syntheticRoot = join(tmpdir(), "synthetic-entrypoint-env-root-do-not-create");
  runSyntheticSelection(t, "test", DEFAULT_FILES, {
    PM_SKILL_BUNDLE: join(tmpdir(), "synthetic-entrypoint-env-bundle"),
    PM_JOURNEY_ROOT: syntheticRoot,
  });
  assert.equal(existsSync(syntheticRoot), false);
});

test("specialized runtime selections exclude default, journey, and extra sentinels", (t) => {
  runSyntheticSelection(t, "test:entrypoints", ENTRYPOINT_FILES);
  runSyntheticSelection(t, "test:journey", JOURNEY_FILES);
});
