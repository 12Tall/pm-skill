import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  validateConfig,
  validateStoredConfig,
} from "../src/runtime-config.js";
import { RuntimeStore } from "../src/store.js";

const root = new URL("..", import.meta.url);
const cli = new URL("../src/cli.js", import.meta.url);
const examplePath = new URL("../config/runtime.example.json", import.meta.url);

function config(overrides = {}) {
  const base = JSON.parse(readFileSync(examplePath, "utf8"));
  return { ...base, ...overrides };
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function runCli(args) {
  return spawnSync(process.execPath, [fileURLToPath(cli), ...args], {
    cwd: root,
    encoding: "utf8",
  });
}

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "pm-runtime-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function assertCliError(result, code) {
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, code);
  return payload;
}

test("validateConfig normalizes strings and returns an independent object", () => {
  const input = config({ host: "  custom-host  " });
  input.scheduler.provider = " openai-codex ";
  const validated = validateConfig(input);
  assert.equal(validated.host, "custom-host");
  assert.equal(validated.scheduler.provider, "openai-codex");
  assert.equal(validated.compaction.threshold, 0.7);
  assert.notEqual(validated, input);
  assert.notEqual(validated.scheduler, input.scheduler);
  input.scheduler.model = "changed";
  assert.equal(validated.scheduler.model, "gpt-6-astra");
});

test("validateConfig rejects missing, unknown, sensitive, and invalid fields", () => {
  const missing = config();
  delete missing.host;
  assert.throws(() => validateConfig(missing), expectCode("INVALID_CONFIG"));
  assert.throws(
    () => validateConfig({ ...config(), apiKey: "secret" }),
    expectCode("INVALID_CONFIG"),
  );
  const nested = config();
  nested.scheduler.token = "secret";
  assert.throws(() => validateConfig(nested), expectCode("INVALID_CONFIG"));
  assert.throws(
    () => validateConfig(config({ dispatchMode: "automatic" })),
    expectCode("INVALID_CONFIG"),
  );
  const threshold = config();
  threshold.compaction.threshold = 0.49;
  assert.throws(() => validateConfig(threshold), expectCode("INVALID_CONFIG"));
  const stringThreshold = config();
  stringThreshold.compaction.threshold = "0.7";
  assert.throws(
    () => validateConfig(stringThreshold),
    expectCode("INVALID_CONFIG"),
  );
  const accessor = config();
  Object.defineProperty(accessor, "host", {
    enumerable: true,
    get() {
      throw new Error("unexpected accessor failure");
    },
  });
  assert.throws(() => validateConfig(accessor), expectCode("INVALID_CONFIG"));
});

test("stored 0.5 profile remains readable through API and CLI without rewrite", (t) => {
  const directory = temporaryDirectory(t);
  const dbPath = join(directory, "runtime.sqlite");
  const legacyConfig = config();
  legacyConfig.compaction.threshold = 0.5;
  const validatedLegacy = validateStoredConfig(legacyConfig);
  assert.deepEqual(validatedLegacy, legacyConfig);
  assert.notEqual(validatedLegacy, legacyConfig);

  const malformedLegacy = JSON.parse(JSON.stringify(legacyConfig));
  malformedLegacy.scheduler.token = "still invalid";
  assert.throws(
    () => validateStoredConfig(malformedLegacy),
    expectCode("INVALID_CONFIG"),
  );

  const configJson = JSON.stringify(legacyConfig);
  const setup = new RuntimeStore(dbPath);
  setup.close();
  const database = new DatabaseSync(dbPath);
  try {
    database
      .prepare(`
        INSERT INTO pm_runtime_profile (
          id, revision, state, config_json, confirmed_by, confirmation_evidence
        ) VALUES (1, 4, 'pending', ?, NULL, NULL)
      `)
      .run(configJson);
  } finally {
    database.close();
  }

  const reader = new RuntimeStore(dbPath);
  try {
    const pending = reader.get();
    assert.equal(pending.revision, 4);
    assert.equal(pending.state, "pending");
    assert.equal(pending.config.compaction.threshold, 0.5);
  } finally {
    reader.close();
  }

  const shown = runCli(["show", "--db", dbPath]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).config.compaction.threshold, 0.5);

  const confirmed = runCli([
    "confirm",
    "--db",
    dbPath,
    "--revision",
    "4",
    "--by",
    "legacy-user",
    "--evidence",
    "legacy approval",
  ]);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(JSON.parse(confirmed.stdout).config.compaction.threshold, 0.5);

  const checked = runCli([
    "check",
    "--db",
    dbPath,
    "--host",
    legacyConfig.host,
    "--revision",
    "4",
  ]);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(checked.stdout).config.compaction.threshold, 0.5);

  const revoked = runCli([
    "revoke",
    "--db",
    dbPath,
    "--reason",
    "legacy configuration retired",
  ]);
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.equal(JSON.parse(revoked.stdout).config.compaction.threshold, 0.5);

  const verify = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(
      verify
        .prepare("SELECT config_json FROM pm_runtime_profile WHERE id = 1")
        .get().config_json,
      configJson,
    );
    assert.equal(
      verify.prepare("SELECT version FROM pm_runtime_schema WHERE id = 1").get()
        .version,
      1,
    );
  } finally {
    verify.close();
  }
});

test("new 0.5 proposals are rejected atomically by API and CLI", (t) => {
  const directory = temporaryDirectory(t);
  const dbPath = join(directory, "runtime.sqlite");
  const legacyCandidate = config();
  legacyCandidate.compaction.threshold = 0.5;
  const thresholdError = (error) =>
    error?.code === "INVALID_CONFIG" &&
    error.message === "compaction.threshold must be 0.7";

  assert.throws(() => validateConfig(legacyCandidate), thresholdError);

  const store = new RuntimeStore(dbPath);
  let beforeProfile;
  let beforeHistory;
  try {
    store.propose(config());
    store.confirm({ revision: 1, actor: "user", evidence: "yes" });
    beforeProfile = store.get();
    beforeHistory = store.history();
    assert.throws(() => store.propose(legacyCandidate), thresholdError);
    assert.deepEqual(store.get(), beforeProfile);
    assert.deepEqual(store.history(), beforeHistory);
  } finally {
    store.close();
  }

  const configPath = join(directory, "legacy-candidate.json");
  writeFileSync(configPath, JSON.stringify(legacyCandidate));
  const failure = assertCliError(
    runCli(["propose", "--db", dbPath, "--config", configPath]),
    "INVALID_CONFIG",
  );
  assert.equal(failure.error.message, "compaction.threshold must be 0.7");

  const reopened = new RuntimeStore(dbPath);
  try {
    assert.deepEqual(reopened.get(), beforeProfile);
    assert.deepEqual(reopened.history(), beforeHistory);
  } finally {
    reopened.close();
  }
});

test("store lifecycle requires a fresh proposal after revocation", () => {
  const store = new RuntimeStore(":memory:");
  try {
    assert.equal(store.get(), null);
    const pending = store.propose(config());
    assert.deepEqual(
      { revision: pending.revision, state: pending.state },
      { revision: 1, state: "pending" },
    );
    assert.throws(
      () => store.assertConfirmed({ host: "pi", revision: 1 }),
      expectCode("NOT_CONFIRMED"),
    );

    const confirmed = store.confirm({
      revision: 1,
      actor: "user",
      evidence: "explicit yes",
    });
    assert.equal(confirmed.state, "confirmed");
    assert.equal(confirmed.confirmedBy, "user");
    assert.equal(store.assertConfirmed({ host: "pi", revision: 1 }).revision, 1);
    assert.throws(
      () => store.assertConfirmed({ host: "other", revision: 1 }),
      expectCode("HOST_MISMATCH"),
    );
    assert.throws(
      () => store.assertConfirmed({ host: " pi ", revision: 1 }),
      expectCode("HOST_MISMATCH"),
    );

    const revoked = store.revoke({ reason: "changed host" });
    assert.equal(revoked.state, "revoked");
    assert.equal(revoked.confirmedBy, null);
    assert.throws(
      () => store.confirm({ revision: 1, actor: "user", evidence: "again" }),
      expectCode("INVALID_STATE"),
    );

    const second = store.propose(config());
    assert.equal(second.revision, 2);
    assert.equal(second.state, "pending");
  } finally {
    store.close();
  }
});

test("same config proposal increments revision and clears confirmation", () => {
  const store = new RuntimeStore(":memory:");
  try {
    store.propose(config());
    store.confirm({ revision: 1, actor: "user", evidence: "yes" });
    const second = store.propose(config());
    assert.equal(second.revision, 2);
    assert.equal(second.state, "pending");
    assert.equal(second.confirmedBy, null);
  } finally {
    store.close();
  }
});

test("mutation failures are atomic and do not add audit entries", () => {
  const store = new RuntimeStore(":memory:");
  try {
    store.propose(config());
    assert.throws(
      () => store.confirm({ revision: 2, actor: "user", evidence: "yes" }),
      expectCode("STALE_REVISION"),
    );
    assert.throws(
      () => store.confirm({ revision: 1, actor: " ", evidence: "yes" }),
      expectCode("INVALID_ARGUMENT"),
    );
    assert.throws(() => store.confirm(null), expectCode("INVALID_ARGUMENT"));
    assert.throws(() => store.revoke(null), expectCode("INVALID_ARGUMENT"));
    assert.throws(() => store.assertConfirmed(null), expectCode("INVALID_ARGUMENT"));
    assert.equal(store.get().state, "pending");
    assert.deepEqual(store.history().map((entry) => entry.action), ["propose"]);
  } finally {
    store.close();
  }
});

test("history has stable shape and malicious SQL-like text remains data", () => {
  const store = new RuntimeStore(":memory:");
  try {
    store.propose(config({ host: "x'); DROP TABLE pm_runtime_history; --" }));
    store.confirm({
      revision: 1,
      actor: "u'); --",
      evidence: "e'); DROP TABLE pm_runtime_profile; --",
    });
    store.revoke({ reason: "r'); DROP TABLE pm_runtime_schema; --" });
    assert.deepEqual(store.history(), [
      { id: 1, action: "propose", revision: 1, actor: null, evidence: null },
      {
        id: 2,
        action: "confirm",
        revision: 1,
        actor: "u'); --",
        evidence: "e'); DROP TABLE pm_runtime_profile; --",
      },
      {
        id: 3,
        action: "revoke",
        revision: 1,
        actor: null,
        evidence: "r'); DROP TABLE pm_runtime_schema; --",
      },
    ]);
  } finally {
    store.close();
  }
});

test("database reopens without resetting profile or history", (t) => {
  const directory = temporaryDirectory(t);
  const dbPath = join(directory, "nested", "runtime.sqlite");
  const first = new RuntimeStore(dbPath);
  first.propose(config());
  first.confirm({ revision: 1, actor: "user", evidence: "yes" });
  first.close();

  const second = new RuntimeStore(dbPath);
  try {
    assert.equal(second.get().state, "confirmed");
    assert.equal(second.history().length, 2);
    assert.equal(second.propose(config()).revision, 2);
  } finally {
    second.close();
  }
});

test("two connections allocate revisions without losing updates", (t) => {
  const directory = temporaryDirectory(t);
  const dbPath = join(directory, "runtime.sqlite");
  const first = new RuntimeStore(dbPath);
  const second = new RuntimeStore(dbPath);
  try {
    assert.equal(first.propose(config()).revision, 1);
    assert.equal(second.propose(config({ host: "second" })).revision, 2);
    assert.equal(first.get().revision, 2);
    assert.deepEqual(
      first.history().map((entry) => entry.revision),
      [1, 2],
    );
  } finally {
    first.close();
    second.close();
  }
});

test("higher owned schema version is rejected without resetting it", (t) => {
  const directory = temporaryDirectory(t);
  const dbPath = join(directory, "runtime.sqlite");
  const setup = new RuntimeStore(dbPath);
  setup.close();

  const script = `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(dbPath)});
    db.prepare('UPDATE pm_runtime_schema SET version = 2 WHERE id = 1').run();
    db.close();
  `;
  assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", script]).status, 0);
  assert.throws(() => new RuntimeStore(dbPath), expectCode("UNSUPPORTED_SCHEMA_VERSION"));

  const verify = `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(dbPath)});
    console.log(db.prepare('SELECT version FROM pm_runtime_schema WHERE id = 1').get().version);
    db.close();
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", verify], {
    encoding: "utf8",
  });
  assert.equal(result.stdout.trim(), "2");
});

test("CLI help is one-line JSON and has no database side effect", (t) => {
  const directory = temporaryDirectory(t);
  const dbPath = join(directory, "should-not-exist.sqlite");
  const result = runCli(["--help"]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.trim().split("\n").length, 1);
  assert.equal(typeof JSON.parse(result.stdout).usage, "string");
  assert.throws(() => readFileSync(dbPath));
});

test("CLI propose, show, confirm, check, history, and revoke smoke flow", (t) => {
  const directory = temporaryDirectory(t);
  const dbPath = join(directory, "runtime.sqlite");
  const configPath = join(directory, "config.json");
  writeFileSync(configPath, JSON.stringify(config()));

  const proposed = runCli(["propose", "--db", dbPath, "--config", configPath]);
  assert.equal(proposed.status, 0, proposed.stderr);
  assert.equal(JSON.parse(proposed.stdout).state, "pending");

  const shown = runCli(["show", "--db", dbPath]);
  assert.equal(JSON.parse(shown.stdout).revision, 1);

  const confirmed = runCli([
    "confirm",
    "--db",
    dbPath,
    "--revision",
    "1",
    "--by",
    "user",
    "--evidence",
    "explicit yes",
  ]);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(JSON.parse(confirmed.stdout).state, "confirmed");

  const checked = runCli([
    "check",
    "--db",
    dbPath,
    "--host",
    "pi",
    "--revision",
    "1",
  ]);
  assert.equal(checked.status, 0, checked.stderr);
  assertCliError(
    runCli([
      "check",
      "--db",
      dbPath,
      "--host",
      " pi ",
      "--revision",
      "1",
    ]),
    "HOST_MISMATCH",
  );

  const history = runCli(["history", "--db", dbPath]);
  assert.deepEqual(
    JSON.parse(history.stdout).map((entry) => entry.action),
    ["propose", "confirm"],
  );

  const revoked = runCli(["revoke", "--db", dbPath, "--reason", "changed"]);
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.equal(JSON.parse(revoked.stdout).state, "revoked");
});

test("CLI errors use stderr JSON, nonzero status, and strict parsing", () => {
  for (const args of [
    ["unknown"],
    ["constructor"],
    ["toString"],
    ["__proto__"],
    ["show", "--db"],
    ["show", "--db", "x", "extra"],
    ["show", "--db", "x", "--other", "y"],
    ["show", "--db", "x", "--db", "y"],
  ]) {
    assertCliError(runCli(args), "INVALID_ARGUMENT");
  }
});

test("CLI validates candidate and semantic arguments before creating SQLite", (t) => {
  const directory = temporaryDirectory(t);
  const invalidConfigPath = join(directory, "invalid.json");
  writeFileSync(invalidConfigPath, "{}");

  const cases = [
    {
      args: [
        "propose",
        "--db",
        join(directory, "invalid-config.sqlite"),
        "--config",
        invalidConfigPath,
      ],
      code: "INVALID_CONFIG",
    },
    {
      args: [
        "confirm",
        "--db",
        join(directory, "invalid-revision.sqlite"),
        "--revision",
        "0",
        "--by",
        "user",
        "--evidence",
        "yes",
      ],
      code: "INVALID_ARGUMENT",
    },
    {
      args: [
        "confirm",
        "--db",
        join(directory, "blank-actor.sqlite"),
        "--revision",
        "1",
        "--by",
        "   ",
        "--evidence",
        "yes",
      ],
      code: "INVALID_ARGUMENT",
    },
    {
      args: [
        "revoke",
        "--db",
        join(directory, "blank-reason.sqlite"),
        "--reason",
        "   ",
      ],
      code: "INVALID_ARGUMENT",
    },
    {
      args: [
        "check",
        "--db",
        join(directory, "blank-host.sqlite"),
        "--host",
        "   ",
        "--revision",
        "1",
      ],
      code: "INVALID_ARGUMENT",
    },
  ];

  for (const { args, code } of cases) {
    const dbPath = args[args.indexOf("--db") + 1];
    assertCliError(runCli(args), code);
    assert.equal(existsSync(dbPath), false);
  }
});
