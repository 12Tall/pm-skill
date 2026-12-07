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
import * as runtimeConfigModule from "../src/runtime-config.js";
import { RuntimeStore } from "../src/store.js";

const { validateConfig } = runtimeConfigModule;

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
  const compactionOverrides = overrides.compaction ?? {};
  return {
    ...value,
    ...overrides,
    compaction: {
      ...value.compaction,
      ...compactionOverrides,
      threshold: Object.hasOwn(compactionOverrides, "threshold")
        ? compactionOverrides.threshold
        : 0.7,
    },
  };
}

function candidateAtThreshold(threshold, overrides = {}) {
  return candidate({
    ...overrides,
    compaction: { ...(overrides.compaction ?? {}), threshold },
  });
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

function initializeRuntimeDatabase(dbPath) {
  const store = new RuntimeStore(dbPath);
  store.close();
}

function seedStoredProfile(
  dbPath,
  {
    config,
    revision = 1,
    state = "pending",
    confirmedBy = "legacy-owner",
    confirmationEvidence = "legacy explicit approval",
    history = [],
  },
) {
  initializeRuntimeDatabase(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    const isConfirmed = state === "confirmed";
    db.prepare("DELETE FROM pm_runtime_history").run();
    db.prepare("DELETE FROM sqlite_sequence WHERE name = 'pm_runtime_history'").run();
    db.prepare(`
      INSERT INTO pm_runtime_profile (
        id, revision, state, config_json, confirmed_by, confirmation_evidence
      ) VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        revision = excluded.revision,
        state = excluded.state,
        config_json = excluded.config_json,
        confirmed_by = excluded.confirmed_by,
        confirmation_evidence = excluded.confirmation_evidence
    `).run(
      revision,
      state,
      JSON.stringify(config),
      isConfirmed ? confirmedBy : null,
      isConfirmed ? confirmationEvidence : null,
    );
    const insertHistory = db.prepare(`
      INSERT INTO pm_runtime_history (id, action, revision, actor, evidence)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const entry of history) {
      insertHistory.run(
        entry.id,
        entry.action,
        entry.revision,
        entry.actor,
        entry.evidence,
      );
    }
  } finally {
    db.close();
  }
}

function rawRuntimeSnapshot(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const schema = db
      .prepare("SELECT version FROM pm_runtime_schema WHERE id = 1")
      .get();
    const profile = db
      .prepare(`
        SELECT revision, state, config_json, confirmed_by, confirmation_evidence
        FROM pm_runtime_profile
        WHERE id = 1
      `)
      .get();
    const history = db
      .prepare(`
        SELECT id, action, revision, actor, evidence
        FROM pm_runtime_history
        ORDER BY id ASC
      `)
      .all();
    return {
      schemaVersion: schema.version,
      profile: profile ? { ...profile } : null,
      history: history.map((entry) => ({ ...entry })),
    };
  } finally {
    db.close();
  }
}

function thresholdError(error) {
  return (
    error?.code === "INVALID_CONFIG" &&
    error?.message === "compaction.threshold must be 0.7"
  );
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

test("runtime example remains schema version 1 and declares numeric threshold 0.7", () => {
  const example = JSON.parse(readFileSync(examplePath, "utf8"));
  assert.equal(example.schemaVersion, 1);
  assert.equal(example.compaction.threshold, 0.7);
  assert.equal(typeof example.compaction.threshold, "number");
});

test("candidate validation accepts only numeric threshold 0.7 with the exact error message", () => {
  const accepted = validateConfig(candidateAtThreshold(0.7));
  assert.equal(accepted.schemaVersion, 1);
  assert.equal(accepted.compaction.threshold, 0.7);

  for (const threshold of [0.5, 0.6, "0.7"]) {
    assert.throws(
      () => validateConfig(candidateAtThreshold(threshold)),
      thresholdError,
      `candidate threshold ${JSON.stringify(threshold)} must be rejected`,
    );
  }
});

test("validateStoredConfig accepts numeric 0.5 and 0.7 without rewriting either value", () => {
  const validateStoredConfig = runtimeConfigModule.validateStoredConfig;
  assert.equal(typeof validateStoredConfig, "function");

  for (const threshold of [0.5, 0.7]) {
    const input = candidateAtThreshold(threshold);
    const validated = validateStoredConfig(input);
    assert.equal(validated.schemaVersion, 1);
    assert.equal(validated.compaction.threshold, threshold);
    assert.notEqual(validated, input);
    assert.notEqual(validated.compaction, input.compaction);
  }

  for (const threshold of [0.6, "0.7"]) {
    assert.throws(
      () => validateStoredConfig(candidateAtThreshold(threshold)),
      expectCode("INVALID_CONFIG"),
    );
  }

  const malformedLegacy = candidateAtThreshold(0.5);
  malformedLegacy.scheduler.unexpected = true;
  assert.throws(
    () => validateStoredConfig(malformedLegacy),
    expectCode("INVALID_CONFIG"),
  );
});

test("RuntimeStore.propose accepts threshold 0.7 and returns it unchanged", () => {
  const store = new RuntimeStore(":memory:");
  try {
    const proposed = store.propose(candidateAtThreshold(0.7));
    assert.equal(proposed.revision, 1);
    assert.equal(proposed.state, "pending");
    assert.equal(proposed.config.compaction.threshold, 0.7);
    assert.equal(proposed.config.schemaVersion, 1);
  } finally {
    store.close();
  }
});

test("refused API proposals leave a confirmed legacy profile, revision, and history unchanged", () => {
  const directory = freshDirectory();
  const dbPath = join(directory, "runtime.sqlite");
  const legacyConfig = candidateAtThreshold(0.5, { host: "legacy-api" });
  const legacyHistory = [
    { id: 1, action: "propose", revision: 4, actor: null, evidence: null },
    {
      id: 2,
      action: "confirm",
      revision: 4,
      actor: "legacy-owner",
      evidence: "legacy explicit approval",
    },
  ];
  seedStoredProfile(dbPath, {
    config: legacyConfig,
    revision: 4,
    state: "confirmed",
    history: legacyHistory,
  });

  const store = new RuntimeStore(dbPath);
  try {
    const beforeProfile = store.get();
    const beforeHistory = store.history();
    const beforeRaw = rawRuntimeSnapshot(dbPath);
    for (const threshold of [0.5, 0.6, "0.7"]) {
      assert.throws(
        () => store.propose(candidateAtThreshold(threshold, { host: "refused-api" })),
        thresholdError,
      );
      assert.deepEqual(store.get(), beforeProfile);
      assert.deepEqual(store.history(), beforeHistory);
      assert.deepEqual(rawRuntimeSnapshot(dbPath), beforeRaw);
    }
  } finally {
    store.close();
  }
});

test("stored numeric thresholds 0.5 and 0.7 work through every RuntimeStore read path", () => {
  for (const threshold of [0.5, 0.7]) {
    const getPath = join(freshDirectory(), "get.sqlite");
    const getConfig = candidateAtThreshold(threshold, { host: `get-${threshold}` });
    seedStoredProfile(getPath, { config: getConfig, revision: 3 });
    const getBefore = rawRuntimeSnapshot(getPath);
    const getStore = new RuntimeStore(getPath);
    try {
      assert.equal(getStore.get().config.compaction.threshold, threshold);
    } finally {
      getStore.close();
    }
    assert.deepEqual(rawRuntimeSnapshot(getPath), getBefore);

    const confirmPath = join(freshDirectory(), "confirm.sqlite");
    const confirmConfig = candidateAtThreshold(threshold, {
      host: `confirm-${threshold}`,
    });
    seedStoredProfile(confirmPath, { config: confirmConfig, revision: 5 });
    const confirmStore = new RuntimeStore(confirmPath);
    try {
      const confirmed = confirmStore.confirm({
        revision: 5,
        actor: "owner",
        evidence: "explicit approval",
      });
      assert.equal(confirmed.state, "confirmed");
      assert.equal(confirmed.config.compaction.threshold, threshold);
    } finally {
      confirmStore.close();
    }
    const confirmedRaw = rawRuntimeSnapshot(confirmPath);
    assert.equal(confirmedRaw.schemaVersion, 1);
    assert.equal(
      JSON.parse(confirmedRaw.profile.config_json).compaction.threshold,
      threshold,
    );

    const revokePath = join(freshDirectory(), "revoke.sqlite");
    const revokeConfig = candidateAtThreshold(threshold, {
      host: `revoke-${threshold}`,
    });
    seedStoredProfile(revokePath, {
      config: revokeConfig,
      revision: 6,
      state: "confirmed",
    });
    const revokeStore = new RuntimeStore(revokePath);
    try {
      const revoked = revokeStore.revoke({ reason: "synthetic change" });
      assert.equal(revoked.state, "revoked");
      assert.equal(revoked.config.compaction.threshold, threshold);
    } finally {
      revokeStore.close();
    }
    assert.equal(
      JSON.parse(rawRuntimeSnapshot(revokePath).profile.config_json).compaction
        .threshold,
      threshold,
    );

    const assertPath = join(freshDirectory(), "assert.sqlite");
    const assertConfig = candidateAtThreshold(threshold, {
      host: `assert-${threshold}`,
    });
    seedStoredProfile(assertPath, {
      config: assertConfig,
      revision: 7,
      state: "confirmed",
    });
    const assertBefore = rawRuntimeSnapshot(assertPath);
    const assertStore = new RuntimeStore(assertPath);
    try {
      const checked = assertStore.assertConfirmed({
        host: assertConfig.host,
        revision: 7,
      });
      assert.equal(checked.config.compaction.threshold, threshold);
    } finally {
      assertStore.close();
    }
    assert.deepEqual(rawRuntimeSnapshot(assertPath), assertBefore);
  }
});

test("invalid stored thresholds fail every RuntimeStore read path atomically", () => {
  const operations = [
    {
      name: "get",
      state: "pending",
      invoke: (store) => store.get(),
    },
    {
      name: "confirm",
      state: "pending",
      invoke: (store) =>
        store.confirm({ revision: 9, actor: "owner", evidence: "yes" }),
    },
    {
      name: "revoke",
      state: "pending",
      invoke: (store) => store.revoke({ reason: "change" }),
    },
    {
      name: "assertConfirmed",
      state: "confirmed",
      invoke: (store, config) =>
        store.assertConfirmed({ host: config.host, revision: 9 }),
    },
  ];

  for (const threshold of [0.6, "0.7"]) {
    for (const operation of operations) {
      const directory = freshDirectory();
      const dbPath = join(directory, `${operation.name}.sqlite`);
      const config = candidateAtThreshold(threshold, {
        host: `${operation.name}-${String(threshold)}`,
      });
      seedStoredProfile(dbPath, {
        config,
        revision: 9,
        state: operation.state,
      });
      const before = rawRuntimeSnapshot(dbPath);
      const store = new RuntimeStore(dbPath);
      try {
        assert.throws(
          () => operation.invoke(store, config),
          expectCode("INVALID_STATE"),
          `${operation.name} must reject stored threshold ${JSON.stringify(threshold)}`,
        );
      } finally {
        store.close();
      }
      assert.deepEqual(rawRuntimeSnapshot(dbPath), before);
    }
  }
});

test("stored threshold 0.5 keeps strict validation for every other field", () => {
  const directory = freshDirectory();
  const dbPath = join(directory, "runtime.sqlite");
  const malformed = candidateAtThreshold(0.5);
  malformed.implementer.unexpected = "still invalid";
  seedStoredProfile(dbPath, { config: malformed });
  const before = rawRuntimeSnapshot(dbPath);
  const store = new RuntimeStore(dbPath);
  try {
    assert.throws(() => store.get(), expectCode("INVALID_STATE"));
  } finally {
    store.close();
  }
  assert.deepEqual(rawRuntimeSnapshot(dbPath), before);
});

test("a threshold 0.7 proposal replaces confirmed stored 0.5 with a new pending revision", () => {
  const directory = freshDirectory();
  const dbPath = join(directory, "runtime.sqlite");
  const legacyConfig = candidateAtThreshold(0.5, { host: "legacy-host" });
  seedStoredProfile(dbPath, {
    config: legacyConfig,
    revision: 12,
    state: "confirmed",
    confirmedBy: "legacy-owner",
    confirmationEvidence: "legacy explicit approval",
    history: [
      { id: 1, action: "propose", revision: 12, actor: null, evidence: null },
      {
        id: 2,
        action: "confirm",
        revision: 12,
        actor: "legacy-owner",
        evidence: "legacy explicit approval",
      },
    ],
  });

  const store = new RuntimeStore(dbPath);
  try {
    const pending = store.propose(
      candidateAtThreshold(0.7, { host: "replacement-host" }),
    );
    assert.equal(pending.revision, 13);
    assert.equal(pending.state, "pending");
    assert.equal(pending.config.compaction.threshold, 0.7);
    assert.equal(pending.confirmedBy, null);
    assert.equal(pending.confirmationEvidence, null);
    assert.deepEqual(store.history(), [
      { id: 1, action: "propose", revision: 12, actor: null, evidence: null },
      {
        id: 2,
        action: "confirm",
        revision: 12,
        actor: "legacy-owner",
        evidence: "legacy explicit approval",
      },
      { id: 3, action: "propose", revision: 13, actor: null, evidence: null },
    ]);
  } finally {
    store.close();
  }
  const raw = rawRuntimeSnapshot(dbPath);
  assert.equal(raw.schemaVersion, 1);
  assert.equal(JSON.parse(raw.profile.config_json).compaction.threshold, 0.7);
});

test("candidate validation is strict, normalized, and returns a detached JSON object", () => {
  const input = candidate({ host: "  custom-agent  ", dispatchMode: "manual" });
  input.scheduler.provider = " provider ";
  input.compaction.capability = "unsupported";

  const validated = validateConfig(input);
  assert.equal(validated.host, "custom-agent");
  assert.equal(validated.scheduler.provider, "provider");
  assert.equal(validated.dispatchMode, "manual");
  assert.equal(validated.compaction.threshold, 0.7);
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
  badThreshold.compaction.threshold = "0.7";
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

test("CLI proposal threshold rejections are exact and leave a legacy profile plus history unchanged", () => {
  const directory = freshDirectory();
  const dbPath = join(directory, "runtime.sqlite");
  const legacyConfig = candidateAtThreshold(0.5, { host: "legacy-cli" });
  seedStoredProfile(dbPath, {
    config: legacyConfig,
    revision: 4,
    state: "confirmed",
    history: [
      { id: 1, action: "propose", revision: 4, actor: null, evidence: null },
      {
        id: 2,
        action: "confirm",
        revision: 4,
        actor: "legacy-owner",
        evidence: "legacy explicit approval",
      },
    ],
  });

  for (const threshold of [0.5, 0.6, "0.7"]) {
    const configPath = join(directory, `candidate-${String(threshold)}.json`);
    writeFileSync(
      configPath,
      JSON.stringify(candidateAtThreshold(threshold, { host: "refused-cli" })),
    );
    const before = rawRuntimeSnapshot(dbPath);
    const payload = assertCliFailure(
      runCli(["propose", "--db", dbPath, "--config", configPath]),
      "INVALID_CONFIG",
    );
    assert.equal(payload.error.message, "compaction.threshold must be 0.7");
    assert.deepEqual(rawRuntimeSnapshot(dbPath), before);
  }
});

test("CLI stored-profile commands accept 0.5 and 0.7 and reject other thresholds atomically", () => {
  const validOperations = [
    {
      name: "show",
      state: "pending",
      args: (dbPath) => ["show", "--db", dbPath],
    },
    {
      name: "confirm",
      state: "pending",
      args: (dbPath) => [
        "confirm",
        "--db",
        dbPath,
        "--revision",
        "8",
        "--by",
        "owner",
        "--evidence",
        "explicit approval",
      ],
    },
    {
      name: "revoke",
      state: "pending",
      args: (dbPath) => ["revoke", "--db", dbPath, "--reason", "change"],
    },
    {
      name: "check",
      state: "confirmed",
      args: (dbPath, config) => [
        "check",
        "--db",
        dbPath,
        "--host",
        config.host,
        "--revision",
        "8",
      ],
    },
  ];

  for (const threshold of [0.5, 0.7]) {
    for (const operation of validOperations) {
      const directory = freshDirectory();
      const dbPath = join(directory, `${operation.name}.sqlite`);
      const config = candidateAtThreshold(threshold, {
        host: `cli-${operation.name}-${threshold}`,
      });
      seedStoredProfile(dbPath, {
        config,
        revision: 8,
        state: operation.state,
      });
      const before = rawRuntimeSnapshot(dbPath);
      const result = runCli(operation.args(dbPath, config));
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        parseSingleJsonLine(result.stdout).config.compaction.threshold,
        threshold,
      );
      if (operation.name === "show" || operation.name === "check") {
        assert.deepEqual(rawRuntimeSnapshot(dbPath), before);
      } else {
        assert.equal(
          JSON.parse(rawRuntimeSnapshot(dbPath).profile.config_json).compaction
            .threshold,
          threshold,
        );
      }
    }
  }

  for (const threshold of [0.6, "0.7"]) {
    for (const operation of validOperations) {
      const directory = freshDirectory();
      const dbPath = join(directory, `${operation.name}.sqlite`);
      const config = candidateAtThreshold(threshold, {
        host: `cli-invalid-${operation.name}-${String(threshold)}`,
      });
      seedStoredProfile(dbPath, {
        config,
        revision: 8,
        state: operation.state,
      });
      const before = rawRuntimeSnapshot(dbPath);
      assertCliFailure(
        runCli(operation.args(dbPath, config)),
        "INVALID_STATE",
      );
      assert.deepEqual(rawRuntimeSnapshot(dbPath), before);
    }
  }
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
