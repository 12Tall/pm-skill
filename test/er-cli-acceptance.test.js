import assert from "node:assert/strict";
import { assertPosixMode, WINDOWS_NAME_SKIP } from "./fs-capabilities.js";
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
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const htmlCliPath = fileURLToPath(new URL("../src/html-cli.js", import.meta.url));
const ER_MARKER = "<!-- pm-skill:er-html v1 -->";
const PLAN_MARKER = "<!-- pm-skill:plan-html v1 -->";
const REPO_MARKER = "<!-- pm-skill:repo-html v1 -->";

function temporaryDirectory(t, prefix = "pm-er-cli-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function createDatabase(t, schema, options = {}) {
  const directory = temporaryDirectory(t, options.prefix);
  const dbFile = join(directory, options.name ?? "fixture.sqlite");
  const db = new DatabaseSync(dbFile);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(schema);
    options.verify?.(db);
    assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
  } finally {
    db.close();
  }
  const verify = new DatabaseSync(dbFile, { readOnly: true });
  try {
    assert.equal(verify.prepare("PRAGMA quick_check").get().quick_check, "ok");
  } finally {
    verify.close();
  }
  return { directory, dbFile };
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [htmlCliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeout ?? 30000,
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
  });
}

function assertErCommandAvailable() {
  const help = runCli(["er", "--help"]);
  assert.equal(help.status, 0, help.stderr || help.error?.message);
  assert.equal(help.stderr, "");
  assert.match(help.stdout, /\ber\b/u);
}

function parseSingleJsonLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "");
  assert.equal(trimmed.split("\n").length, 1);
  return JSON.parse(trimmed);
}

function assertFailure(result, code) {
  assert.equal(result.status, 1, result.stderr || result.error?.message);
  assert.equal(result.stdout, "");
  const payload = parseSingleJsonLine(result.stderr);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.deepEqual(Object.keys(payload.error).sort(), ["code", "message"]);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  return payload;
}

function assertErSuccess(result) {
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.equal(result.stderr, "");
  const payload = parseSingleJsonLine(result.stdout);
  assert.deepEqual(Object.keys(payload).sort(), [
    "bytes",
    "excluded",
    "foreignKeys",
    "gitIgnored",
    "logicalRelations",
    "out",
    "tables",
  ]);
  return payload;
}

function assertRepoSuccess(result) {
  assert.equal(result.status, 0, result.stderr || result.error?.message);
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

function assertPlanSuccess(result) {
  assert.equal(result.status, 0, result.stderr || result.error?.message);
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

function mode(path) {
  return statSync(path).mode & 0o777;
}

function assertMarkerInFirst512(path, marker) {
  const prefix = readFileSync(path).subarray(0, 512).toString("utf8");
  assert.ok(prefix.includes(marker), `${marker} is not in the first 512 bytes`);
}

function writeRelations(path, relations) {
  writeFileSync(path, JSON.stringify({ version: 1, relations }));
  return path;
}

function assertSqliteRejects(path) {
  let database;
  assert.throws(() => {
    database = new DatabaseSync(path, { readOnly: true });
    database.prepare("SELECT name FROM sqlite_schema").all();
  });
  try {
    database?.close();
  } catch {
    // The malformed connection may already be unusable.
  }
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
    encoding: "utf8",
    input: options.input,
    timeout: options.timeout ?? 30000,
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, options.status ?? 0, result.stderr);
  return result;
}

function createRepository(t) {
  const root = temporaryDirectory(t, "pm-er-cli-repo-");
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(home);
  mkdirSync(repo);
  const fixture = { root, home, repo, gitEnv: isolatedGitEnvironment(home) };
  runGit(fixture, ["init", "-q"]);
  runGit(fixture, ["config", "user.name", "ER CLI Tester"]);
  runGit(fixture, ["config", "user.email", "er-cli@example.invalid"]);
  writeFileSync(join(repo, "tracked.txt"), "tracked content must not leak\n");
  runGit(fixture, ["add", "tracked.txt"]);
  runGit(fixture, ["commit", "-q", "-m", "ER regression commit"], {
    env: {
      GIT_AUTHOR_DATE: "2004-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2004-01-01T00:00:00Z",
    },
  });
  fixture.commit = runGit(fixture, ["rev-parse", "HEAD"]).stdout.trim();
  return fixture;
}

async function createPlanProject(t) {
  const { ProjectStore } = await import("../src/project-store.js");
  const root = temporaryDirectory(t, "pm-er-cli-plan-");
  const project = join(root, "project");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "ER regression plan",
    objective: "Keep export behavior unchanged",
  });
  const store = new ProjectStore(project);
  try {
    store.apply({
      expectedRevision: 1,
      actor: "er-cli-acceptance",
      reason: "synthetic export regression fixture",
      changes: [{ op: "node.add", id: "ER-REGRESSION", title: "Regression node" }],
    });
  } finally {
    store.close();
  }
  return project;
}

test("--help lists export, repo, and er without SQLite side effects, while malformed er syntax is INVALID_ARGUMENT", (t) => {
  const root = temporaryDirectory(t, "pm-er-cli-help-");
  const missingDb = join(root, "must-not-be-created.sqlite");
  for (const args of [["--help"], ["er", "--help"]]) {
    const help = runCli(args);
    assert.equal(help.status, 0, help.stderr);
    assert.equal(help.stderr, "");
    assert.match(help.stdout, /export/u);
    assert.match(help.stdout, /repo/u);
    assert.match(help.stdout, /\ber\b/u);
  }

  const invalidCases = [
    [],
    ["unknown"],
    ["er"],
    ["er", "--db", missingDb],
    ["er", "--out", join(root, "out.html")],
    ["er", "--db"],
    ["er", "--out"],
    ["er", "--db", missingDb, "--out", join(root, "out.html"), "--db", missingDb],
    ["er", "--db", missingDb, "--out", join(root, "out.html"), "--out", join(root, "two.html")],
    ["er", "--db", missingDb, "--out", join(root, "out.html"), "--relations"],
    ["er", "--db", missingDb, "--out", join(root, "out.html"), "--relations", "a", "--relations", "b"],
    ["er", "--db", missingDb, "--out", join(root, "out.html"), "--exclude"],
    ["er", "--db", missingDb, "--out", join(root, "out.html"), "--unknown"],
    ["er", "--db", missingDb, "--out", join(root, "out.html"), "extra"],
  ];
  for (const args of invalidCases) assertFailure(runCli(args), "INVALID_ARGUMENT");
  assert.equal(existsSync(missingDb), false);
  assert.deepEqual(readdirSync(root), []);
});

test("er writes one 0600 marked offline page with exact metadata, relative output resolution, hostile identifiers, and no row, DEFAULT, or CHECK leakage", { skip: WINDOWS_NAME_SKIP }, (t) => {
  const hostileTable = "hostile </script><img onerror=x> & table";
  const rowSentinel = "CLI-ROW-DATA-MUST-NOT-LEAK";
  const defaultSentinel = "CLI-DEFAULT-MUST-NOT-LEAK";
  const checkSentinel = "CLI-CHECK-MUST-NOT-LEAK";
  const { dbFile } = createDatabase(t, `
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      note TEXT DEFAULT '${defaultSentinel}' CHECK(note <> '${checkSentinel}')
    );
    CREATE TABLE named_only (customer_id INTEGER);
    CREATE TABLE ${quoteIdentifier(hostileTable)} (${quoteIdentifier("column <&> name")} TEXT);
    INSERT INTO customers(id, name) VALUES (1, '${rowSentinel}');
    INSERT INTO orders(id, customer_id, note) VALUES (1, 1, 'safe');
  `, {
    name: "database <unsafe> \u202E.sqlite",
    verify(db) {
      assert.equal(db.prepare("SELECT name FROM customers").get().name, rowSentinel);
      const schemaSql = db.prepare("SELECT group_concat(sql, '\n') AS value FROM sqlite_schema").get().value;
      assert.ok(schemaSql.includes(defaultSentinel));
      assert.ok(schemaSql.includes(checkSentinel));
    },
  });
  const relationDirectory = temporaryDirectory(t, "pm-er-cli-success-relations-");
  const relationsFile = writeRelations(join(relationDirectory, "relations.json"), [
    {
      from: "named_only",
      columns: ["customer_id"],
      to: "customers",
      toColumns: ["id"],
      label: "logical customer",
    },
  ]);
  const caller = temporaryDirectory(t, "pm-er-cli-success-caller-");
  mkdirSync(join(caller, "exports"));
  const result = runCli([
    "er",
    "--db", dbFile,
    "--relations", relationsFile,
    "--out", join("exports", "er.html"),
  ], { cwd: caller });
  const payload = assertErSuccess(result);
  const output = join(caller, "exports", "er.html");
  assert.equal(payload.out, output);
  assert.equal(payload.tables, 4);
  assert.equal(payload.foreignKeys, 1);
  assert.equal(payload.logicalRelations, 1);
  assert.equal(payload.excluded, 0);
  assert.equal(payload.gitIgnored, null);
  assertPosixMode(mode(output), 0o600);
  assertMarkerInFirst512(output, ER_MARKER);
  const bytes = readFileSync(output);
  const html = bytes.toString("utf8");
  assert.equal(payload.bytes, bytes.byteLength);
  assert.ok(html.includes("customers"));
  assert.ok(html.includes("logical customer"));
  assert.ok(html.includes("hostile"));
  assert.equal(html.includes(hostileTable), false);
  for (const sentinel of [rowSentinel, defaultSentinel, checkSentinel]) {
    assert.equal(html.includes(sentinel), false, `HTML leaked ${sentinel}`);
  }
});

test("er keeps an omitted target-column foreign key to a missing table unresolved instead of reporting INVALID_DATABASE", (t) => {
  const { dbFile } = createDatabase(t, `
    CREATE TABLE child_missing_implicit (
      id INTEGER PRIMARY KEY,
      missing_id INTEGER REFERENCES missing_parent
    );
  `, {
    verify(db) {
      const key = db.prepare("PRAGMA foreign_key_list('child_missing_implicit')").get();
      assert.equal(key.table, "missing_parent");
      assert.equal(key.from, "missing_id");
      assert.equal(key.to, null);
    },
  });
  const outputRoot = temporaryDirectory(t, "pm-er-cli-missing-implicit-");
  const output = join(outputRoot, "er.html");
  const payload = assertErSuccess(runCli(["er", "--db", dbFile, "--out", output]));
  assert.equal(payload.tables, 1);
  assert.equal(payload.foreignKeys, 1);
  assert.equal(payload.logicalRelations, 0);
  assert.equal(payload.excluded, 0);
  assertMarkerInFirst512(output, ER_MARKER);
  const html = readFileSync(output, "utf8");
  assert.ok(html.includes("child_missing_implicit"));
  assert.ok(html.includes("missing_parent"));
  assert.match(html, /目标不存在或不匹配/u);
  assert.equal(readdirSync(outputRoot).some((name) => name.includes(".tmp-")), false);
});

test("relations are never inferred from customer_id, valid logical labels are escaped, repeated ASCII-case excludes count once, and excluded endpoint names leave no page trace", (t) => {
  const excludedName = "SecretExcludedCliSentinel";
  const customerLabel = "CUSTOMER-LOGICAL </script> & label";
  const secretLabel = "SECRET-RELATION-MUST-DISAPPEAR";
  const { dbFile } = createDatabase(t, `
    CREATE TABLE customers (id INTEGER PRIMARY KEY);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER, secret_id INTEGER);
    CREATE TABLE ${quoteIdentifier(excludedName)} (id INTEGER PRIMARY KEY);
    CREATE TABLE ${quoteIdentifier("ÄTable")} (id INTEGER PRIMARY KEY);
  `, {
    verify(db) {
      assert.equal(db.prepare("PRAGMA foreign_key_list('orders')").all().length, 0);
    },
  });
  const root = temporaryDirectory(t, "pm-er-cli-relations-");
  const noRelationsOutput = join(root, "without-relations.html");
  const without = assertErSuccess(runCli(["er", "--db", dbFile, "--out", noRelationsOutput]));
  assert.equal(without.foreignKeys, 0);
  assert.equal(without.logicalRelations, 0);
  assert.equal(readFileSync(noRelationsOutput, "utf8").includes("CUSTOMER-LOGICAL"), false);

  const relationsFile = writeRelations(join(root, "relations.json"), [
    {
      from: "orders",
      columns: ["customer_id"],
      to: "customers",
      toColumns: ["id"],
      label: customerLabel,
    },
    {
      from: "orders",
      columns: ["secret_id"],
      to: excludedName,
      toColumns: ["id"],
      label: secretLabel,
    },
  ]);
  const excludedOutput = join(root, "excluded.html");
  const excluded = assertErSuccess(runCli([
    "er",
    "--db", dbFile,
    "--relations", relationsFile,
    "--exclude", excludedName.toUpperCase(),
    "--exclude", excludedName.toLowerCase(),
    "--out", excludedOutput,
  ]));
  assert.equal(excluded.tables, 3);
  assert.equal(excluded.foreignKeys, 0);
  assert.equal(excluded.logicalRelations, 1);
  assert.equal(excluded.excluded, 1);
  const html = readFileSync(excludedOutput, "utf8");
  assert.ok(html.includes("CUSTOMER-LOGICAL"));
  assert.equal(html.includes(customerLabel), false);
  assert.equal(html.includes(excludedName), false);
  assert.equal(html.includes(secretLabel), false);

  for (const [name, excludedValue] of [["wildcard", "Secret*"], ["unicode-case", "ätable"]]) {
    const output = join(root, `${name}.html`);
    assertFailure(
      runCli(["er", "--db", dbFile, "--exclude", excludedValue, "--out", output]),
      "NOT_FOUND",
    );
    assert.equal(existsSync(output), false);
  }
});

test("every invalid relations-file category is INVALID_ARGUMENT, leaves its bytes unchanged, and creates no output", { timeout: 120000 }, (t) => {
  const { dbFile } = createDatabase(t, `
    CREATE TABLE parent (id INTEGER PRIMARY KEY, code TEXT UNIQUE);
    CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER, parent_code TEXT);
  `);
  const root = temporaryDirectory(t, "pm-er-cli-invalid-relations-");
  assertErCommandAvailable();
  const validRelation = {
    from: "child",
    columns: ["parent_id"],
    to: "parent",
    toColumns: ["id"],
  };
  const cases = [
    ["malformed-json", "{"],
    ["invalid-utf8", Buffer.from([0xff, 0xfe, 0xfd])],
    ["top-null", "null"],
    ["top-array", "[]"],
    ["missing-version", JSON.stringify({ relations: [] })],
    ["wrong-version", JSON.stringify({ version: 2, relations: [] })],
    ["string-version", JSON.stringify({ version: "1", relations: [] })],
    ["missing-relations", JSON.stringify({ version: 1 })],
    ["null-relations", JSON.stringify({ version: 1, relations: null })],
    ["object-relations", JSON.stringify({ version: 1, relations: {} })],
    ["top-extra", JSON.stringify({ version: 1, relations: [], extra: true })],
    ["null-relation", JSON.stringify({ version: 1, relations: [null] })],
    ["empty-relation", JSON.stringify({ version: 1, relations: [{}] })],
    ["missing-from", JSON.stringify({ version: 1, relations: [{ ...validRelation, from: undefined }] })],
    ["missing-columns", JSON.stringify({ version: 1, relations: [{ from: "child", to: "parent", toColumns: ["id"] }] })],
    ["missing-to", JSON.stringify({ version: 1, relations: [{ from: "child", columns: ["parent_id"], toColumns: ["id"] }] })],
    ["missing-to-columns", JSON.stringify({ version: 1, relations: [{ from: "child", columns: ["parent_id"], to: "parent" }] })],
    ["relation-extra", JSON.stringify({ version: 1, relations: [{ ...validRelation, extra: true }] })],
    ["empty-from", JSON.stringify({ version: 1, relations: [{ ...validRelation, from: "" }] })],
    ["numeric-from", JSON.stringify({ version: 1, relations: [{ ...validRelation, from: 1 }] })],
    ["empty-to", JSON.stringify({ version: 1, relations: [{ ...validRelation, to: "" }] })],
    ["numeric-to", JSON.stringify({ version: 1, relations: [{ ...validRelation, to: 1 }] })],
    ["columns-not-array", JSON.stringify({ version: 1, relations: [{ ...validRelation, columns: "parent_id" }] })],
    ["empty-columns", JSON.stringify({ version: 1, relations: [{ ...validRelation, columns: [] }] })],
    ["non-string-column", JSON.stringify({ version: 1, relations: [{ ...validRelation, columns: [1] }] })],
    ["empty-column", JSON.stringify({ version: 1, relations: [{ ...validRelation, columns: [""] }] })],
    ["target-columns-not-array", JSON.stringify({ version: 1, relations: [{ ...validRelation, toColumns: "id" }] })],
    ["empty-target-columns", JSON.stringify({ version: 1, relations: [{ ...validRelation, toColumns: [] }] })],
    ["non-string-target-column", JSON.stringify({ version: 1, relations: [{ ...validRelation, toColumns: [1] }] })],
    ["empty-target-column", JSON.stringify({ version: 1, relations: [{ ...validRelation, toColumns: [""] }] })],
    ["unequal-column-count", JSON.stringify({ version: 1, relations: [{ ...validRelation, columns: ["parent_id", "parent_code"] }] })],
    ["label-not-string", JSON.stringify({ version: 1, relations: [{ ...validRelation, label: 1 }] })],
    ["label-too-long", JSON.stringify({ version: 1, relations: [{ ...validRelation, label: "x".repeat(201) }] })],
    ["unknown-from-table", JSON.stringify({ version: 1, relations: [{ ...validRelation, from: "missing" }] })],
    ["unknown-to-table", JSON.stringify({ version: 1, relations: [{ ...validRelation, to: "missing" }] })],
    ["unknown-from-column", JSON.stringify({ version: 1, relations: [{ ...validRelation, columns: ["missing"] }] })],
    ["unknown-to-column", JSON.stringify({ version: 1, relations: [{ ...validRelation, toColumns: ["missing"] }] })],
    ["too-many-relations", JSON.stringify({ version: 1, relations: Array.from({ length: 1001 }, () => validRelation) })],
    ["too-large", `${" ".repeat(1024 * 1024 + 1)}${JSON.stringify({ version: 1, relations: [] })}`],
  ];

  const missing = join(root, "missing.json");
  const missingOutput = join(root, "missing-output.html");
  assertFailure(
    runCli(["er", "--db", dbFile, "--relations", missing, "--out", missingOutput]),
    "INVALID_ARGUMENT",
  );
  assert.equal(existsSync(missing), false);
  assert.equal(existsSync(missingOutput), false);

  const directoryRelations = join(root, "relations-directory");
  mkdirSync(directoryRelations);
  const directoryOutput = join(root, "directory-output.html");
  assertFailure(
    runCli(["er", "--db", dbFile, "--relations", directoryRelations, "--out", directoryOutput]),
    "INVALID_ARGUMENT",
  );
  assert.equal(existsSync(directoryOutput), false);

  for (let index = 0; index < cases.length; index += 1) {
    const [name, contents] = cases[index];
    const relationsFile = join(root, `${String(index).padStart(2, "0")}-${name}.json`);
    const output = join(root, `${String(index).padStart(2, "0")}-${name}.html`);
    writeFileSync(relationsFile, contents);
    const before = readFileSync(relationsFile);
    assertFailure(
      runCli(["er", "--db", dbFile, "--relations", relationsFile, "--out", output]),
      "INVALID_ARGUMENT",
    );
    assert.deepEqual(readFileSync(relationsFile), before, `${name} relations bytes changed`);
    assert.equal(existsSync(output), false, `${name} created output`);
  }
  assert.equal(readdirSync(root).some((name) => name.includes(".tmp-")), false);
});

test("missing, directory, symbolic, non-SQLite, and corrupted database inputs map to the contract codes without creating output", (t) => {
  const root = temporaryDirectory(t, "pm-er-cli-invalid-db-");
  const valid = createDatabase(t, "CREATE TABLE valid_table (id INTEGER PRIMARY KEY);");
  const symbolic = join(root, "symbolic.sqlite");
  symlinkSync(valid.dbFile, symbolic);

  const missing = join(root, "missing.sqlite");
  const directory = join(root, "database-directory");
  mkdirSync(directory);
  const nonSqlite = join(root, "not-sqlite.bin");
  writeFileSync(nonSqlite, "this is not a SQLite database");
  assertSqliteRejects(nonSqlite);

  const corrupted = join(root, "corrupted.sqlite");
  let db = new DatabaseSync(corrupted);
  db.exec("CREATE TABLE damaged (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO damaged(value) VALUES ('keep');");
  db.close();
  const damagedBytes = readFileSync(corrupted);
  damagedBytes.fill(0xff, 100, Math.min(500, damagedBytes.length));
  writeFileSync(corrupted, damagedBytes);
  assertSqliteRejects(corrupted);

  const cases = [
    ["missing", missing, "INVALID_ARGUMENT"],
    ["directory", directory, "INVALID_ARGUMENT"],
    ["symbolic", symbolic, "INVALID_ARGUMENT"],
    ["non-sqlite", nonSqlite, "INVALID_DATABASE"],
    ["corrupted", corrupted, "INVALID_DATABASE"],
  ];
  for (const [name, dbFile, code] of cases) {
    const output = join(root, `${name}.html`);
    assertFailure(runCli(["er", "--db", dbFile, "--out", output]), code);
    assert.equal(existsSync(output), false);
  }
  assert.equal(existsSync(missing), false);
  assert.equal(lstatSync(symbolic).isSymbolicLink(), true);
  assert.deepEqual(readFileSync(corrupted), damagedBytes);
});

test("an exclusive real SQLite lock waits about five seconds, reports BUSY, and leaves the database and output unchanged", { timeout: 20000 }, (t) => {
  const { dbFile } = createDatabase(t, `
    PRAGMA journal_mode = DELETE;
    CREATE TABLE locked_table (id INTEGER PRIMARY KEY, value TEXT);
    INSERT INTO locked_table(value) VALUES ('locked-row');
  `);
  const outputRoot = temporaryDirectory(t, "pm-er-cli-locked-output-");
  const output = join(outputRoot, "locked.html");
  const before = readFileSync(dbFile);
  const locker = new DatabaseSync(dbFile);
  locker.exec("BEGIN EXCLUSIVE");
  let result;
  const started = Date.now();
  try {
    result = runCli(["er", "--db", dbFile, "--out", output], { timeout: 12000 });
  } finally {
    locker.exec("ROLLBACK");
    locker.close();
  }
  const elapsed = Date.now() - started;
  assertFailure(result, "BUSY");
  assert.ok(elapsed >= 4500, `BUSY returned too early after ${elapsed}ms`);
  assert.ok(elapsed < 11000, `BUSY returned too late after ${elapsed}ms`);
  assert.equal(existsSync(output), false);
  assert.deepEqual(readFileSync(dbFile), before);
  assert.deepEqual(readdirSync(outputRoot), []);
});

test("successful er CLI reads leave DELETE main bytes and WAL main/committed-WAL bytes unchanged", (t) => {
  const deleteFixture = createDatabase(t, `
    PRAGMA journal_mode = DELETE;
    CREATE TABLE delete_mode (id INTEGER PRIMARY KEY, value TEXT);
    INSERT INTO delete_mode(value) VALUES ('delete-row');
  `);
  const deleteOutput = join(temporaryDirectory(t, "pm-er-cli-delete-output-"), "delete.html");
  const deleteBefore = readFileSync(deleteFixture.dbFile);
  assertErSuccess(runCli(["er", "--db", deleteFixture.dbFile, "--out", deleteOutput]));
  assert.deepEqual(readFileSync(deleteFixture.dbFile), deleteBefore);
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    assert.equal(existsSync(`${deleteFixture.dbFile}${suffix}`), false);
  }
  let verify = new DatabaseSync(deleteFixture.dbFile, { readOnly: true });
  assert.equal(verify.prepare("SELECT value FROM delete_mode").get().value, "delete-row");
  verify.close();

  const walDirectory = temporaryDirectory(t, "pm-er-cli-wal-db-");
  const walFile = join(walDirectory, "wal.sqlite");
  const keeper = new DatabaseSync(walFile);
  try {
    assert.equal(String(keeper.prepare("PRAGMA journal_mode = WAL").get().journal_mode).toLowerCase(), "wal");
    keeper.exec(`
      CREATE TABLE wal_mode (id INTEGER PRIMARY KEY, value TEXT);
      INSERT INTO wal_mode(value) VALUES ('wal-row');
    `);
    assert.equal(existsSync(`${walFile}-wal`), true);
    const mainBefore = readFileSync(walFile);
    const walBefore = readFileSync(`${walFile}-wal`);
    const walOutput = join(temporaryDirectory(t, "pm-er-cli-wal-output-"), "wal.html");
    assertErSuccess(runCli(["er", "--db", walFile, "--out", walOutput]));
    assert.deepEqual(readFileSync(walFile), mainBefore);
    assert.deepEqual(readFileSync(`${walFile}-wal`), walBefore);
    assert.equal(keeper.prepare("SELECT value FROM wal_mode").get().value, "wal-row");
  } finally {
    keeper.close();
  }
});

test("--out cannot alias the database, its journal/WAL/SHM sidecars, or the relations file, and every protected byte remains intact", (t) => {
  const root = temporaryDirectory(t, "pm-er-cli-alias-");
  const dbFile = join(root, "alias.sqlite");
  const keeper = new DatabaseSync(dbFile);
  try {
    assert.equal(String(keeper.prepare("PRAGMA journal_mode = WAL").get().journal_mode).toLowerCase(), "wal");
    keeper.exec("CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (parent_id INTEGER);");
    assertErCommandAvailable();
    const relationsFile = writeRelations(join(root, "relations.json"), [
      { from: "child", columns: ["parent_id"], to: "parent", toColumns: ["id"] },
    ]);
    assert.equal(existsSync(`${dbFile}-wal`), true);
    assert.equal(existsSync(`${dbFile}-shm`), true);
    const protectedPaths = [dbFile, `${dbFile}-wal`, `${dbFile}-shm`, relationsFile];
    const before = new Map(protectedPaths.map((path) => [path, readFileSync(path)]));
    const forbiddenOutputs = [dbFile, `${dbFile}-wal`, `${dbFile}-shm`, `${dbFile}-journal`, relationsFile];
    for (const output of forbiddenOutputs) {
      assertFailure(
        runCli(["er", "--db", dbFile, "--relations", relationsFile, "--out", output]),
        "INVALID_ARGUMENT",
      );
      for (const [path, bytes] of before) assert.deepEqual(readFileSync(path), bytes, `${path} changed`);
      if (output.endsWith("-journal")) assert.equal(existsSync(output), false);
    }
  } finally {
    keeper.close();
  }
});

test("overwrite accepts only an early ER marker and rejects ordinary, late, plan, and repo pages without changing them", (t) => {
  const { dbFile } = createDatabase(t, "CREATE TABLE marker_table (id INTEGER PRIMARY KEY);");
  const root = temporaryDirectory(t, "pm-er-cli-markers-");
  const cases = [
    ["ordinary.html", Buffer.from("ordinary user file")],
    ["late.html", Buffer.concat([Buffer.alloc(512, "x"), Buffer.from(ER_MARKER)])],
    ["plan.html", Buffer.from(`${PLAN_MARKER}\nPLAN-BYTES-MUST-STAY`)],
    ["repo.html", Buffer.from(`${REPO_MARKER}\nREPO-BYTES-MUST-STAY`)],
  ];
  for (const [name, bytes] of cases) {
    const output = join(root, name);
    writeFileSync(output, bytes);
    assertFailure(runCli(["er", "--db", dbFile, "--out", output]), "OUTPUT_EXISTS");
    assert.deepEqual(readFileSync(output), bytes);
  }

  const generated = join(root, "generated.html");
  writeFileSync(generated, `${"x".repeat(100)}${ER_MARKER}\nOLD-ER-BYTES`);
  chmodSync(generated, 0o644);
  const payload = assertErSuccess(runCli(["er", "--db", dbFile, "--out", generated]));
  assertMarkerInFirst512(generated, ER_MARKER);
  assert.equal(readFileSync(generated, "utf8").includes("OLD-ER-BYTES"), false);
  assertPosixMode(mode(generated), 0o600);
  assert.equal(payload.bytes, readFileSync(generated).byteLength);
  assert.equal(readdirSync(root).some((name) => name.includes(".tmp-")), false);
});

test("symbolic targets, directories, hard links, symbolic parents, and missing parents are INVALID_ARGUMENT with unchanged referents and no temporary files", (t) => {
  const { dbFile } = createDatabase(t, "CREATE TABLE output_safety (id INTEGER PRIMARY KEY);");
  const root = temporaryDirectory(t, "pm-er-cli-unsafe-output-");
  assertErCommandAvailable();
  const databaseBefore = readFileSync(dbFile);

  const referent = join(root, "referent.html");
  writeFileSync(referent, "SYMLINK-REFERENT-MUST-STAY");
  const symbolic = join(root, "symbolic.html");
  symlinkSync(referent, symbolic);
  assertFailure(runCli(["er", "--db", dbFile, "--out", symbolic]), "INVALID_ARGUMENT");
  assert.equal(lstatSync(symbolic).isSymbolicLink(), true);
  assert.equal(readFileSync(referent, "utf8"), "SYMLINK-REFERENT-MUST-STAY");

  const directoryTarget = join(root, "directory.html");
  mkdirSync(directoryTarget);
  assertFailure(runCli(["er", "--db", dbFile, "--out", directoryTarget]), "INVALID_ARGUMENT");

  const original = join(root, "hard-original.html");
  const hard = join(root, "hard-target.html");
  const hardBytes = Buffer.from(`${ER_MARKER}\nHARD-LINK-BYTES-MUST-STAY`);
  writeFileSync(original, hardBytes);
  linkSync(original, hard);
  assert.ok(statSync(hard).nlink > 1);
  assertFailure(runCli(["er", "--db", dbFile, "--out", hard]), "INVALID_ARGUMENT");
  assert.deepEqual(readFileSync(original), hardBytes);
  assert.deepEqual(readFileSync(hard), hardBytes);

  const realParent = join(root, "real-parent");
  const linkedParent = join(root, "linked-parent");
  mkdirSync(realParent);
  symlinkSync(realParent, linkedParent, "dir");
  assertFailure(runCli(["er", "--db", dbFile, "--out", join(linkedParent, "er.html")]), "INVALID_ARGUMENT");
  assert.deepEqual(readdirSync(realParent), []);

  const missingParent = join(root, "missing", "er.html");
  assertFailure(runCli(["er", "--db", dbFile, "--out", missingParent]), "INVALID_ARGUMENT");
  assert.equal(existsSync(join(root, "missing")), false);
  assert.equal(readdirSync(root).some((name) => name.includes(".tmp-")), false);
  assert.deepEqual(readFileSync(dbFile), databaseBefore);
});

test("over-500-table and over-10000-column databases are TOO_LARGE before any output is written", { timeout: 120000 }, (t) => {
  const root = temporaryDirectory(t, "pm-er-cli-limits-");
  const tableFile = join(root, "too-many-tables.sqlite");
  let db = new DatabaseSync(tableFile);
  try {
    db.exec(`BEGIN;${Array.from({ length: 501 }, (_, index) =>
      `CREATE TABLE t_${String(index).padStart(3, "0")} (value TEXT);`).join("")}COMMIT;`);
    assert.equal(db.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().count, 501);
  } finally {
    db.close();
  }
  const tableOutput = join(root, "too-many-tables.html");
  assertFailure(runCli(["er", "--db", tableFile, "--out", tableOutput], { timeout: 90000 }), "TOO_LARGE");
  assert.equal(existsSync(tableOutput), false);

  const columnFile = join(root, "too-many-columns.sqlite");
  db = new DatabaseSync(columnFile);
  try {
    const statements = Array.from({ length: 100 }, (_, tableIndex) => {
      const count = tableIndex === 99 ? 101 : 100;
      const columns = Array.from({ length: count }, (_, columnIndex) =>
        `c_${String(columnIndex).padStart(3, "0")} TEXT`).join(",");
      return `CREATE TABLE c_${String(tableIndex).padStart(3, "0")} (${columns});`;
    }).join("");
    db.exec(`BEGIN;${statements}COMMIT;`);
    const total = Array.from({ length: 100 }, (_, tableIndex) =>
      db.prepare(`PRAGMA table_info('c_${String(tableIndex).padStart(3, "0")}')`).all().length)
      .reduce((sum, count) => sum + count, 0);
    assert.equal(total, 10001);
  } finally {
    db.close();
  }
  const columnOutput = join(root, "too-many-columns.html");
  assertFailure(runCli(["er", "--db", columnFile, "--out", columnOutput], { timeout: 90000 }), "TOO_LARGE");
  assert.equal(existsSync(columnOutput), false);
  assert.equal(readdirSync(root).some((name) => name.includes(".tmp-")), false);
});

test("export and repo retain their original payloads and markers, repo ignores a corrupt plan database, and neither command can overwrite an ER page", async (t) => {
  const repository = createRepository(t);
  const corruptPm = join(repository.repo, ".pm");
  mkdirSync(corruptPm);
  const corruptPlanDb = join(corruptPm, "project.sqlite");
  writeFileSync(corruptPlanDb, "CORRUPT-PLAN-DATABASE-MUST-STAY");
  const corruptBefore = readFileSync(corruptPlanDb);
  const outputRoot = temporaryDirectory(t, "pm-er-cli-regression-output-");
  const repoOutput = join(outputRoot, "repo.html");
  const repoPayload = assertRepoSuccess(runCli([
    "repo", "--project", repository.repo, "--out", repoOutput,
  ], { env: repository.gitEnv }));
  assert.equal(repoPayload.commit, repository.commit);
  assert.equal(repoPayload.files, 1);
  assert.equal(repoPayload.excluded, 0);
  assert.equal(repoPayload.worktree, null);
  assertMarkerInFirst512(repoOutput, REPO_MARKER);
  assert.deepEqual(readFileSync(corruptPlanDb), corruptBefore);

  const project = await createPlanProject(t);
  const planOutput = join(outputRoot, "plan.html");
  const planPayload = assertPlanSuccess(runCli([
    "export", "--project", project, "--out", planOutput,
  ]));
  assert.equal(planPayload.revision, 2);
  assert.equal(planPayload.nodes, 1);
  assert.equal(planPayload.details, true);
  assertMarkerInFirst512(planOutput, PLAN_MARKER);

  const { dbFile } = createDatabase(t, "CREATE TABLE er_regression (id INTEGER PRIMARY KEY);");
  const erOutput = join(outputRoot, "er.html");
  assertErSuccess(runCli(["er", "--db", dbFile, "--out", erOutput]));
  assertMarkerInFirst512(erOutput, ER_MARKER);

  const erBefore = readFileSync(erOutput);
  assertFailure(
    runCli(["repo", "--project", repository.repo, "--out", erOutput], { env: repository.gitEnv }),
    "OUTPUT_EXISTS",
  );
  assert.deepEqual(readFileSync(erOutput), erBefore);
  assertFailure(runCli(["export", "--project", project, "--out", erOutput]), "OUTPUT_EXISTS");
  assert.deepEqual(readFileSync(erOutput), erBefore);

  const repoBefore = readFileSync(repoOutput);
  const planBefore = readFileSync(planOutput);
  assertFailure(runCli(["er", "--db", dbFile, "--out", repoOutput]), "OUTPUT_EXISTS");
  assertFailure(runCli(["er", "--db", dbFile, "--out", planOutput]), "OUTPUT_EXISTS");
  assert.deepEqual(readFileSync(repoOutput), repoBefore);
  assert.deepEqual(readFileSync(planOutput), planBefore);
  assert.deepEqual(readdirSync(outputRoot).sort(), ["er.html", "plan.html", "repo.html"]);
});
