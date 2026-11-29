import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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
import test, { after } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { validateConfig } from "../src/runtime-config.js";
import { RuntimeStore } from "../src/store.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const storeUrl = new URL("../src/store.js", import.meta.url).href;
const examplePath = fileURLToPath(
  new URL("../config/runtime.example.json", import.meta.url),
);

const temporaryDirectories = new Set();
after(() => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

function freshDirectory() {
  const directory = mkdtempSync(join(tmpdir(), "pm-runtime-acceptance-"));
  temporaryDirectories.add(directory);
  return directory;
}

function candidate(overrides = {}) {
  const value = JSON.parse(readFileSync(examplePath, "utf8"));
  return { ...value, ...overrides };
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function parseSingleJsonLine(text) {
  assert.equal(text.trim().split("\n").length, 1);
  return JSON.parse(text);
}

function assertCliFailure(result, code) {
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  const payload = parseSingleJsonLine(result.stderr);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  return payload;
}

function concurrentProposer(dbPath, host) {
  const script = `
    import { RuntimeStore } from ${JSON.stringify(storeUrl)};
    const config = JSON.parse(process.env.PM_ACCEPTANCE_CONFIG);
    const store = new RuntimeStore(process.env.PM_ACCEPTANCE_DB);
    process.send({ type: "ready" });
    process.once("message", () => {
      try {
        const profile = store.propose(config);
        store.close();
        process.send({ type: "result", revision: profile.revision }, () => {
          process.disconnect();
        });
      } catch (error) {
        try { store.close(); } catch {}
        process.send({
          type: "error",
          code: error?.code ?? null,
          message: error?.message ?? "operation failed",
        }, () => process.disconnect());
      }
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: root,
    env: {
      ...process.env,
      PM_ACCEPTANCE_DB: dbPath,
      PM_ACCEPTANCE_CONFIG: JSON.stringify(candidate({ host })),
    },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  let readyResolve;
  let readyReject;
  let resultResolve;
  let resultReject;
  let finished = false;
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const result = new Promise((resolve, reject) => {
    resultResolve = resolve;
    resultReject = reject;
  });

  child.on("message", (message) => {
    if (message?.type === "ready") readyResolve();
    if (message?.type === "result") {
      finished = true;
      resultResolve(message.revision);
    }
    if (message?.type === "error") {
      finished = true;
      resultReject(
        new Error(
          `child proposal failed (${message.code ?? "no-code"}): ${message.message}`,
        ),
      );
    }
  });
  child.on("error", (error) => {
    readyReject(error);
    resultReject(error);
  });
  child.on("exit", (code) => {
    if (!finished) {
      const error = new Error(`child exited before reporting a result (${code}): ${stderr}`);
      readyReject(error);
      resultReject(error);
    }
  });
  // Attach handlers immediately: startup failure can reject before the test
  // reaches its result await. Awaiting the original promises still fails.
  ready.catch(() => {});
  result.catch(() => {});

  return { child, ready, result };
}

test("candidate validation is strict, normalized, and returns a detached JSON object", () => {
  const input = candidate({ host: "  custom-agent  ", dispatchMode: "manual" });
  input.scheduler.provider = " provider ";
  input.compaction.capability = "unsupported";

  const validated = validateConfig(input);
  assert.equal(validated.host, "custom-agent");
  assert.equal(validated.scheduler.provider, "provider");
  assert.equal(validated.dispatchMode, "manual");
  assert.equal(validated.compaction.capability, "unsupported");
  assert.notEqual(validated, input);
  assert.notEqual(validated.scheduler, input.scheduler);
  assert.notEqual(validated.compaction, input.compaction);

  input.scheduler.model = "mutated-after-validation";
  input.compaction.capability = "supported";
  assert.equal(validated.scheduler.model, "gpt-6-astra");
  assert.equal(validated.compaction.capability, "unsupported");
});

test("missing, malformed, and unknown sensitive candidate fields are rejected without echoing secrets", () => {
  const secret = "sk-acceptance-DO-NOT-ECHO";
  const cases = [];

  const missing = candidate();
  delete missing.host;
  cases.push(missing);
  cases.push({ ...candidate(), apiKey: secret });

  const nestedSecret = candidate();
  nestedSecret.scheduler.token = secret;
  cases.push(nestedSecret);

  const badThreshold = candidate();
  badThreshold.compaction.threshold = "0.5";
  cases.push(badThreshold);
  cases.push(candidate({ dispatchMode: "automatic" }));
  cases.push(candidate({ host: " ".repeat(3) }));

  for (const value of cases) {
    assert.throws(
      () => validateConfig(value),
      (error) =>
        error?.code === "INVALID_CONFIG" && !error.message.includes(secret),
    );
  }
});

test("first proposal is pending and cannot pass the confirmation guard", () => {
  const store = new RuntimeStore(":memory:");
  try {
    assert.equal(store.get(), null);
    assert.throws(
      () => store.assertConfirmed({ host: "pi", revision: 1 }),
      expectCode("NOT_CONFIRMED"),
    );

    const profile = store.propose(candidate());
    assert.deepEqual(
      {
        revision: profile.revision,
        state: profile.state,
        confirmedBy: profile.confirmedBy,
        confirmationEvidence: profile.confirmationEvidence,
      },
      {
        revision: 1,
        state: "pending",
        confirmedBy: null,
        confirmationEvidence: null,
      },
    );
    assert.throws(
      () => store.assertConfirmed({ host: "pi", revision: 1 }),
      expectCode("NOT_CONFIRMED"),
    );
    assert.deepEqual(store.history(), [
      { id: 1, action: "propose", revision: 1, actor: null, evidence: null },
    ]);
  } finally {
    store.close();
  }
});

test("confirmation requires the current revision and host matching is exact", () => {
  const store = new RuntimeStore(":memory:");
  try {
    store.propose(candidate({ host: "Agent-X" }));
    assert.throws(
      () => store.confirm({ revision: 2, actor: "owner", evidence: "yes" }),
      expectCode("STALE_REVISION"),
    );
    const confirmed = store.confirm({
      revision: 1,
      actor: " owner ",
      evidence: " explicit approval ",
    });
    assert.equal(confirmed.state, "confirmed");
    assert.equal(confirmed.confirmedBy, "owner");
    assert.equal(confirmed.confirmationEvidence, "explicit approval");
    assert.equal(
      store.assertConfirmed({ host: "Agent-X", revision: 1 }).revision,
      1,
    );
    assert.throws(
      () => store.assertConfirmed({ host: "agent-x", revision: 1 }),
      expectCode("HOST_MISMATCH"),
    );
    assert.throws(
      () => store.assertConfirmed({ host: "Agent-X-extra", revision: 1 }),
      expectCode("HOST_MISMATCH"),
    );
    assert.throws(
      () => store.assertConfirmed({ host: "Agent-X", revision: 2 }),
      expectCode("STALE_REVISION"),
    );
  } finally {
    store.close();
  }
});

test("a model change creates a new pending revision and invalidates the old approval", () => {
  const store = new RuntimeStore(":memory:");
  try {
    store.propose(candidate());
    store.confirm({ revision: 1, actor: "owner", evidence: "approved v1" });

    const changed = candidate();
    changed.implementer.model = "gpt-5.6-sol-new";
    const pending = store.propose(changed);
    assert.equal(pending.revision, 2);
    assert.equal(pending.state, "pending");
    assert.equal(pending.confirmedBy, null);
    assert.throws(
      () => store.confirm({ revision: 1, actor: "owner", evidence: "old approval" }),
      expectCode("STALE_REVISION"),
    );
    assert.throws(
      () => store.assertConfirmed({ host: "pi", revision: 2 }),
      expectCode("NOT_CONFIRMED"),
    );
    assert.deepEqual(
      store.history().map(({ action, revision }) => ({ action, revision })),
      [
        { action: "propose", revision: 1 },
        { action: "confirm", revision: 1 },
        { action: "propose", revision: 2 },
      ],
    );
  } finally {
    store.close();
  }
});

test("same-config reproposal and revocation both require a fresh proposal before confirmation", () => {
  const store = new RuntimeStore(":memory:");
  try {
    store.propose(candidate());
    store.confirm({ revision: 1, actor: "owner", evidence: "yes" });
    const repeated = store.propose(candidate());
    assert.equal(repeated.revision, 2);
    assert.equal(repeated.state, "pending");
    store.confirm({ revision: 2, actor: "owner", evidence: "yes again" });

    assert.throws(
      () => store.confirm({ revision: 2, actor: "owner", evidence: "duplicate" }),
      expectCode("INVALID_STATE"),
    );
    const revoked = store.revoke({ reason: "host or model is changing" });
    assert.equal(revoked.state, "revoked");
    assert.equal(revoked.confirmedBy, null);
    assert.equal(revoked.confirmationEvidence, null);
    assert.throws(
      () => store.confirm({ revision: 2, actor: "owner", evidence: "reconfirm" }),
      expectCode("INVALID_STATE"),
    );

    const third = store.propose(candidate({ dispatchMode: "external-cli" }));
    assert.equal(third.revision, 3);
    assert.equal(third.state, "pending");
  } finally {
    store.close();
  }
});

test("invalid and stale mutations do not change profile state or append audit entries", () => {
  const store = new RuntimeStore(":memory:");
  try {
    assert.throws(() => store.revoke({ reason: "none" }), expectCode("NOT_FOUND"));
    store.propose(candidate());
    const before = store.history();

    for (const operation of [
      () => store.confirm({ revision: 2, actor: "owner", evidence: "yes" }),
      () => store.confirm({ revision: 1, actor: " ", evidence: "yes" }),
      () => store.confirm({ revision: 1, actor: "owner", evidence: " " }),
      () => store.revoke({ reason: " " }),
      () => store.assertConfirmed({ host: "pi", revision: 0 }),
    ]) {
      assert.throws(operation);
      assert.equal(store.get().state, "pending");
      assert.deepEqual(store.history(), before);
    }
  } finally {
    store.close();
  }
});

test("fault-injected audit failure rolls back the corresponding profile mutation", () => {
  const directory = freshDirectory();
  const dbPath = join(directory, "runtime.sqlite");
  const first = new RuntimeStore(dbPath);
  first.propose(candidate());
  first.close();

  // Intentional fault injection against the current owned audit table. This checks
  // the contract that a profile mutation and its audit row commit atomically.
  const injector = new DatabaseSync(dbPath);
  injector.exec(`
    CREATE TRIGGER pm_runtime_acceptance_fail_confirm_audit
    BEFORE INSERT ON pm_runtime_history
    WHEN NEW.action = 'confirm'
    BEGIN
      SELECT RAISE(ABORT, 'forced acceptance audit failure');
    END
  `);
  injector.close();

  const store = new RuntimeStore(dbPath);
  try {
    assert.throws(() =>
      store.confirm({ revision: 1, actor: "owner", evidence: "yes" }),
    );
    assert.equal(store.get().state, "pending");
    assert.equal(store.get().confirmedBy, null);
    assert.deepEqual(
      store.history().map((entry) => entry.action),
      ["propose"],
    );
  } finally {
    store.close();
  }
});

test("SQL-like text remains data and profile plus audit persist across reopen", () => {
  const directory = freshDirectory();
  const dbPath = join(directory, "nested", "runtime.sqlite");
  const hostileHost = "x'); DROP TABLE pm_runtime_history; --";
  const actor = "owner'); --";
  const evidence = "yes'); DROP TABLE pm_runtime_profile; --";
  const reason = "change'); DROP TABLE pm_runtime_schema; --";

  const first = new RuntimeStore(dbPath);
  first.propose(candidate({ host: hostileHost }));
  first.confirm({ revision: 1, actor, evidence });
  first.revoke({ reason });
  first.close();

  const second = new RuntimeStore(dbPath);
  try {
    const profile = second.get();
    assert.equal(profile.revision, 1);
    assert.equal(profile.state, "revoked");
    assert.equal(profile.config.host, hostileHost);
    assert.equal(profile.confirmedBy, null);
    assert.deepEqual(second.history(), [
      { id: 1, action: "propose", revision: 1, actor: null, evidence: null },
      { id: 2, action: "confirm", revision: 1, actor, evidence },
      { id: 3, action: "revoke", revision: 1, actor: null, evidence: reason },
    ]);
    assert.equal(second.propose(candidate()).revision, 2);
  } finally {
    second.close();
  }
});

test("multiple open connections preserve monotonically increasing revisions and stale protection", () => {
  const directory = freshDirectory();
  const dbPath = join(directory, "runtime.sqlite");
  const first = new RuntimeStore(dbPath);
  const second = new RuntimeStore(dbPath);
  const third = new RuntimeStore(dbPath);
  try {
    assert.equal(first.propose(candidate({ host: "one" })).revision, 1);
    assert.equal(second.propose(candidate({ host: "two" })).revision, 2);
    assert.equal(third.propose(candidate({ host: "three" })).revision, 3);
    assert.throws(
      () => first.confirm({ revision: 1, actor: "owner", evidence: "stale" }),
      expectCode("STALE_REVISION"),
    );
    assert.equal(second.get().revision, 3);
    assert.deepEqual(
      third.history().map((entry) => entry.revision),
      [1, 2, 3],
    );
  } finally {
    first.close();
    second.close();
    third.close();
  }
});

test("concurrent proposals from separate processes allocate every revision exactly once", { timeout: 15000 }, async (t) => {
  const directory = freshDirectory();
  const dbPath = join(directory, "runtime.sqlite");
  const setup = new RuntimeStore(dbPath);
  setup.close();

  const workers = Array.from({ length: 6 }, (_, index) =>
    concurrentProposer(dbPath, `process-${index + 1}`),
  );
  t.after(() => {
    for (const { child } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  });
  await Promise.all(workers.map((worker) => worker.ready));
  for (const worker of workers) worker.child.send("go");
  const revisions = await Promise.all(workers.map((worker) => worker.result));
  assert.deepEqual(
    revisions.toSorted((left, right) => left - right),
    [1, 2, 3, 4, 5, 6],
  );

  const verify = new RuntimeStore(dbPath);
  try {
    assert.equal(verify.get().revision, 6);
    assert.deepEqual(
      verify.history().map((entry) => entry.revision),
      [1, 2, 3, 4, 5, 6],
    );
  } finally {
    verify.close();
  }
});

test("a higher runtime schema version is rejected without downgrade or damage to unrelated data", () => {
  const directory = freshDirectory();
  const dbPath = join(directory, "runtime.sqlite");
  const setup = new RuntimeStore(dbPath);
  setup.close();

  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE unrelated_application_data (value TEXT NOT NULL)");
  db.prepare("INSERT INTO unrelated_application_data (value) VALUES (?)").run(
    "keep-me",
  );
  db.prepare("UPDATE pm_runtime_schema SET version = 99 WHERE id = 1").run();
  db.close();

  assert.throws(
    () => new RuntimeStore(dbPath),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );

  const verify = new DatabaseSync(dbPath);
  assert.equal(
    verify.prepare("SELECT version FROM pm_runtime_schema WHERE id = 1").get()
      .version,
    99,
  );
  assert.equal(
    verify.prepare("SELECT value FROM unrelated_application_data").get().value,
    "keep-me",
  );
  verify.close();
});

test("CLI help variants emit one JSON line and have no filesystem side effects", () => {
  const directory = freshDirectory();
  const dbPath = join(directory, "must-not-exist.sqlite");
  for (const args of [["--help"], ["help"]]) {
    const result = runCli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const payload = parseSingleJsonLine(result.stdout);
    assert.equal(typeof payload.usage, "string");
    assert.equal(typeof payload.commands.propose, "string");
    assert.equal(existsSync(dbPath), false);
  }
});

test("CLI performs the complete persisted pending-confirmed-revoked flow", () => {
  const directory = freshDirectory();
  const dbPath = join(directory, "runtime.sqlite");
  const configPath = join(directory, "candidate.json");
  writeFileSync(configPath, JSON.stringify(candidate()));

  const proposed = runCli(["propose", "--db", dbPath, "--config", configPath]);
  assert.equal(proposed.status, 0, proposed.stderr);
  assert.equal(parseSingleJsonLine(proposed.stdout).state, "pending");

  assertCliFailure(
    runCli(["check", "--db", dbPath, "--host", "pi", "--revision", "1"]),
    "NOT_CONFIRMED",
  );

  const confirmed = runCli([
    "confirm",
    "--db",
    dbPath,
    "--revision",
    "1",
    "--by",
    "owner",
    "--evidence",
    "explicit user approval",
  ]);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(parseSingleJsonLine(confirmed.stdout).state, "confirmed");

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
  assert.equal(parseSingleJsonLine(checked.stdout).confirmedBy, "owner");

  assertCliFailure(
    runCli(["check", "--db", dbPath, "--host", "PI", "--revision", "1"]),
    "HOST_MISMATCH",
  );

  const history = runCli(["history", "--db", dbPath]);
  assert.deepEqual(
    parseSingleJsonLine(history.stdout).map((entry) => entry.action),
    ["propose", "confirm"],
  );

  const revoked = runCli([
    "revoke",
    "--db",
    dbPath,
    "--reason",
    "configuration changed",
  ]);
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.equal(parseSingleJsonLine(revoked.stdout).state, "revoked");

  const shown = runCli(["show", "--db", dbPath]);
  const profile = parseSingleJsonLine(shown.stdout);
  assert.equal(profile.state, "revoked");
  assert.equal(profile.confirmedBy, null);
});

test("CLI strictly rejects unknown commands, unknown/duplicate/missing options, extra arguments, and bad revisions", () => {
  const directory = freshDirectory();
  const dbPath = join(directory, "runtime.sqlite");
  const cases = [
    [],
    ["unknown"],
    ["show", "--db"],
    ["show", "--db", dbPath, "extra"],
    ["show", "--db", dbPath, "--other", "value"],
    ["show", "--db", dbPath, "--db", dbPath],
    ["confirm", "--db", dbPath, "--revision", "0", "--by", "u", "--evidence", "e"],
    ["confirm", "--db", dbPath, "--revision", "01", "--by", "u", "--evidence", "e"],
    ["confirm", "--db", dbPath, "--revision", "1.0", "--by", "u", "--evidence", "e"],
    [
      "confirm",
      "--db",
      dbPath,
      "--revision",
      "9007199254740992",
      "--by",
      "u",
      "--evidence",
      "e",
    ],
  ];

  for (const args of cases) {
    assertCliFailure(runCli(args), "INVALID_ARGUMENT");
  }
});

test("CLI sensitive unknown fields are rejected without secret disclosure or database creation", () => {
  const directory = freshDirectory();
  const dbPath = join(directory, "runtime.sqlite");
  const configPath = join(directory, "candidate.json");
  const secret = "sk-cli-acceptance-DO-NOT-ECHO";
  writeFileSync(configPath, JSON.stringify({ ...candidate(), apiKey: secret }));

  const result = runCli(["propose", "--db", dbPath, "--config", configPath]);
  assertCliFailure(result, "INVALID_CONFIG");
  assert.equal(result.stderr.includes(secret), false);
  assert.equal(result.stdout.includes(secret), false);
  assert.equal(
    existsSync(dbPath),
    false,
    "the CLI must load and validate the candidate before creating or changing the database",
  );
});

test("CLI does not infer a proposal from environment variables when --config is absent", () => {
  const directory = freshDirectory();
  const dbPath = join(directory, "runtime.sqlite");
  const secret = "environment-secret-must-not-be-read";
  const result = runCli(["propose", "--db", dbPath], {
    env: {
      API_KEY: secret,
      PM_RUNTIME_CONFIG: JSON.stringify(candidate()),
    },
  });
  assertCliFailure(result, "INVALID_ARGUMENT");
  assert.equal(result.stderr.includes(secret), false);
  assert.equal(existsSync(dbPath), false);
});
