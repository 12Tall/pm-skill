const PREFIX = "pm_project_constraint_";
const SECURITY_PREFIX = "SEC-";
const TABLES = Object.freeze({
  schema: `${PREFIX}schema`,
  items: `${PREFIX}items`,
  nodes: `${PREFIX}nodes`,
  reviews: `${PREFIX}reviews`,
  reviewLinks: `${PREFIX}review_links`,
  verifications: `${PREFIX}verifications`,
});
const OBJECTS = new Set(Object.values(TABLES));
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const CONSTRAINT_STATUSES = new Set(["proposed", "confirmed", "retired"]);
const CLASSIFICATIONS = new Set([
  "implementation-defect",
  "test-expectation-wrong",
  "requirement-undecided",
  "environment",
]);
const DECISIONS = new Set([
  "fix-implementation",
  "fix-test",
  "ask-user",
  "fix-environment",
]);
const REVIEW_STATES = new Set(["open", "resolved"]);
const RESULTS = new Set(["pass", "fail", "not-run"]);
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const EXPECTED_COLUMNS = new Map([
  [TABLES.schema, ["id", "version"]],
  [TABLES.items, [
    "id", "title", "rule", "scope", "forbidden", "verification", "status",
    "source_input_id", "confirmed_input_id", "created_revision", "updated_revision",
  ]],
  [TABLES.nodes, ["constraint_id", "node_id", "position"]],
  [TABLES.reviews, [
    "id", "node_id", "test", "assertion", "classification", "decision", "state",
    "platform", "failure_sha", "fix_sha", "evidence", "created_revision", "updated_revision",
  ]],
  [TABLES.reviewLinks, ["review_id", "kind", "target_id", "position"]],
  [TABLES.verifications, [
    "id", "constraint_id", "node_id", "artifact", "artifact_sha256", "method",
    "exit_code", "result", "platform", "executor", "sha", "details", "created_revision",
  ]],
]);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalidState(message = "constraint extension is invalid") {
  return codedError("INVALID_STATE", message);
}

function identifierKey(value) {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    result += code >= 65 && code <= 90
      ? String.fromCharCode(code + 32)
      : value[index];
  }
  return result;
}

function extensionObjects(db) {
  return db.prepare(`
    SELECT name, type, sql
    FROM sqlite_master
    WHERE type IN ('table', 'view')
    ORDER BY name ASC
  `).all().map((row) => ({ ...row, key: identifierKey(row.name) }))
    .filter((row) => row.key.startsWith(PREFIX));
}

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_xinfo(${table})`).all();
}

function exactColumns(db, table, expected) {
  const columns = tableColumns(db, table);
  return columns.length === expected.length && columns.every(
    (column, index) => column.name === expected[index] && column.hidden === 0,
  );
}

function requirePrimaryKey(db, table, expected) {
  const actual = tableColumns(db, table)
    .filter((column) => column.pk > 0)
    .toSorted((left, right) => left.pk - right.pk)
    .map((column) => column.name);
  if (actual.length !== expected.length ||
      actual.some((name, index) => name !== expected[index])) throw invalidState();
}

function validId(value) {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function codePointLength(value) {
  return Array.from(value).length;
}

function validText(value, maximum, { empty = false } = {}) {
  return typeof value === "string" && value === value.trim() &&
    (empty || codePointLength(value) > 0) && codePointLength(value) <= maximum;
}

function validRevision(value, maximum) {
  return Number.isSafeInteger(value) && value > 0 && value <= maximum;
}

function validDecision(classification, decision) {
  if (classification === "implementation-defect") return decision === "fix-implementation";
  if (classification === "environment") return decision === "fix-environment";
  return decision === "fix-test" || decision === "ask-user";
}

function requireSchemaSql(db, table, fragments) {
  const row = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table);
  if (typeof row?.sql !== "string") throw invalidState();
  const normalized = row.sql.toLowerCase().split(/\s+/u).join(" ")
    .split("( ").join("(")
    .split(" )").join(")");
  for (const fragment of fragments) {
    if (!normalized.includes(fragment)) throw invalidState();
  }
}

function foreignKeys(db, table) {
  return db.prepare(`PRAGMA foreign_key_list(${table})`).all().map((row) => ({
    from: row.from,
    table: row.table,
    to: row.to,
  }));
}

function requireForeignKeys(db, table, expected) {
  const actual = foreignKeys(db, table);
  if (actual.length !== expected.length) throw invalidState();
  for (const item of expected) {
    if (!actual.some((row) =>
      row.from === item.from && row.table === item.table && row.to === item.to)) {
      throw invalidState();
    }
  }
}

function validateStructure(db) {
  requireExactTableSql(db);
  requireSchemaSql(db, TABLES.schema, [
    "check (id = 1)",
    "check (version > 0)",
  ]);
  requireSchemaSql(db, TABLES.items, [
    "status in ('proposed','confirmed','retired')",
    "references pm_project_inputs(id)",
    "status = 'confirmed' and confirmed_input_id is not null",
    "status <> 'confirmed' and confirmed_input_id is null",
  ]);
  requireSchemaSql(db, TABLES.reviews, [
    "classification in ('implementation-defect','test-expectation-wrong','requirement-undecided','environment')",
    "decision in ('fix-implementation','fix-test','ask-user','fix-environment')",
    "state in ('open','resolved')",
    "state = 'open' or evidence <> ''",
    "failure_sha is null or (length(failure_sha) = 40",
    "fix_sha is null or (length(fix_sha) = 40",
  ]);
  requireSchemaSql(db, TABLES.reviewLinks, [
    "kind in ('constraint','input')",
  ]);
  requireSchemaSql(db, TABLES.verifications, [
    "result in ('pass','fail','not-run')",
    "artifact_sha256 is null or (length(artifact_sha256) = 64",
    "sha is null or (length(sha) = 40",
    "exit_code is null or typeof(exit_code) = 'integer'",
    "result <> 'pass' or (artifact_sha256 is not null and exit_code is not null)",
  ]);
  requirePrimaryKey(db, TABLES.schema, ["id"]);
  requirePrimaryKey(db, TABLES.items, ["id"]);
  requirePrimaryKey(db, TABLES.nodes, ["constraint_id", "node_id"]);
  requirePrimaryKey(db, TABLES.reviews, ["id"]);
  requirePrimaryKey(db, TABLES.reviewLinks, ["review_id", "kind", "target_id"]);
  requirePrimaryKey(db, TABLES.verifications, ["id"]);
  requireForeignKeys(db, TABLES.items, [
    { from: "source_input_id", table: "pm_project_inputs", to: "id" },
    { from: "confirmed_input_id", table: "pm_project_inputs", to: "id" },
  ]);
  requireForeignKeys(db, TABLES.nodes, [
    { from: "constraint_id", table: TABLES.items, to: "id" },
    { from: "node_id", table: "pm_project_nodes", to: "id" },
  ]);
  requireForeignKeys(db, TABLES.reviews, [
    { from: "node_id", table: "pm_project_nodes", to: "id" },
  ]);
  requireForeignKeys(db, TABLES.reviewLinks, [
    { from: "review_id", table: TABLES.reviews, to: "id" },
  ]);
  requireForeignKeys(db, TABLES.verifications, [
    { from: "constraint_id", table: TABLES.items, to: "id" },
    { from: "node_id", table: "pm_project_nodes", to: "id" },
  ]);
}

function validateRows(db) {
  const meta = db.prepare("SELECT revision FROM pm_project_meta WHERE id = 1").get();
  if (!Number.isSafeInteger(meta?.revision) || meta.revision < 1) throw invalidState();
  const inputs = new Map(db.prepare("SELECT id, kind FROM pm_project_inputs").all()
    .map((row) => [row.id, row.kind]));
  const nodes = new Set(db.prepare("SELECT id FROM pm_project_nodes").all()
    .map((row) => row.id));

  const constraints = new Set();
  for (const row of db.prepare(`SELECT * FROM ${TABLES.items}`).all()) {
    if (!validId(row.id) || constraints.has(row.id) ||
      !validText(row.title, 200) || !validText(row.rule, 4000) ||
      !validText(row.scope, 4000) || !validText(row.forbidden, 4000) ||
      !validText(row.verification, 4000) || !CONSTRAINT_STATUSES.has(row.status) ||
      !validId(row.source_input_id) || !inputs.has(row.source_input_id) ||
      !validRevision(row.created_revision, meta.revision) ||
      !validRevision(row.updated_revision, meta.revision) ||
      row.created_revision > row.updated_revision) {
      throw invalidState();
    }
    if (row.status === "confirmed") {
      if (!validId(row.confirmed_input_id) || inputs.get(row.confirmed_input_id) !== "user") {
        throw invalidState();
      }
    } else if (row.confirmed_input_id !== null) {
      throw invalidState();
    }
    constraints.add(row.id);
  }

  const nodePairs = new Set();
  const nodePositions = new Set();
  for (const row of db.prepare(`SELECT * FROM ${TABLES.nodes}`).all()) {
    const pair = `${row.constraint_id}\u0000${row.node_id}`;
    const position = `${row.constraint_id}\u0000${row.position}`;
    if (!constraints.has(row.constraint_id) || !nodes.has(row.node_id) ||
      !Number.isSafeInteger(row.position) || row.position < 0 ||
      nodePairs.has(pair) || nodePositions.has(position)) throw invalidState();
    nodePairs.add(pair);
    nodePositions.add(position);
  }

  const reviews = new Set();
  for (const row of db.prepare(`SELECT * FROM ${TABLES.reviews}`).all()) {
    if (!validId(row.id) || reviews.has(row.id) || !nodes.has(row.node_id) ||
      !validText(row.test, 4000) || !validText(row.assertion, 4000) ||
      !CLASSIFICATIONS.has(row.classification) || !DECISIONS.has(row.decision) ||
      !validDecision(row.classification, row.decision) || !REVIEW_STATES.has(row.state) ||
      (row.platform !== null && !validText(row.platform, 4000)) ||
      (row.failure_sha !== null && !SHA_PATTERN.test(row.failure_sha)) ||
      (row.fix_sha !== null && !SHA_PATTERN.test(row.fix_sha)) ||
      !validText(row.evidence, 4000, { empty: true }) ||
      (row.state === "resolved" && row.evidence.length === 0) ||
      !validRevision(row.created_revision, meta.revision) ||
      !validRevision(row.updated_revision, meta.revision) ||
      row.created_revision > row.updated_revision) throw invalidState();
    reviews.add(row.id);
  }

  const linkPairs = new Set();
  const linkPositions = new Set();
  for (const row of db.prepare(`SELECT * FROM ${TABLES.reviewLinks}`).all()) {
    const pair = `${row.review_id}\u0000${row.kind}\u0000${row.target_id}`;
    const position = `${row.review_id}\u0000${row.kind}\u0000${row.position}`;
    const targetExists = row.kind === "constraint"
      ? constraints.has(row.target_id)
      : inputs.has(row.target_id);
    if (!reviews.has(row.review_id) || !["constraint", "input"].includes(row.kind) ||
      !validId(row.target_id) || !targetExists || !Number.isSafeInteger(row.position) ||
      row.position < 0 || linkPairs.has(pair) || linkPositions.has(position)) {
      throw invalidState();
    }
    linkPairs.add(pair);
    linkPositions.add(position);
  }

  const verifications = new Set();
  for (const row of db.prepare(`SELECT * FROM ${TABLES.verifications}`).all()) {
    if (!validId(row.id) || verifications.has(row.id) || !constraints.has(row.constraint_id) ||
      (row.node_id !== null && !nodes.has(row.node_id)) ||
      !validText(row.artifact, 4000) ||
      (row.artifact_sha256 !== null && !SHA256_PATTERN.test(row.artifact_sha256)) ||
      !validText(row.method, 4000) ||
      (row.exit_code !== null && !Number.isSafeInteger(row.exit_code)) ||
      !RESULTS.has(row.result) || !validText(row.platform, 4000) ||
      !validText(row.executor, 4000) ||
      (row.sha !== null && !SHA_PATTERN.test(row.sha)) ||
      !validText(row.details, 4000, { empty: true }) ||
      !validRevision(row.created_revision, meta.revision) ||
      (row.result === "pass" &&
        (row.artifact_sha256 === null || row.exit_code === null))) throw invalidState();
    verifications.add(row.id);
  }
}

export function isSecurityConstraint({ id }) {
  return id.startsWith(SECURITY_PREFIX);
}

// 宿主提醒只需判断是否存在，不读取约束正文，也不为旧库创建扩展表。
export function hasConfirmedSecurityConstraints(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(TABLES.items)) {
    return false;
  }
  return Boolean(db.prepare(`
    SELECT 1 FROM ${TABLES.items} WHERE status = 'confirmed' AND id GLOB ? LIMIT 1
  `).get(`${SECURITY_PREFIX}*`));
}

export function ensureConstraintExtension(db) {
  const objects = extensionObjects(db);
  if (objects.length === 0) return false;
  const byKey = new Map();
  for (const object of objects) {
    if (byKey.has(object.key)) throw invalidState();
    byKey.set(object.key, object);
  }
  const schemaObject = byKey.get(TABLES.schema);
  if (!schemaObject || schemaObject.type !== "table") throw invalidState();
  if (!exactColumns(db, TABLES.schema, EXPECTED_COLUMNS.get(TABLES.schema))) {
    throw invalidState();
  }
  const schemaRows = db.prepare(`SELECT id, version FROM ${TABLES.schema}`).all();
  if (schemaRows.length !== 1 || schemaRows[0].id !== 1 ||
    !Number.isSafeInteger(schemaRows[0].version) || schemaRows[0].version <= 0) {
    throw invalidState();
  }
  if (schemaRows[0].version !== 1) {
    throw codedError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "constraint schema version is not supported",
    );
  }
  if (objects.length !== OBJECTS.size ||
    [...OBJECTS].some((name) => byKey.get(name)?.type !== "table") ||
    [...byKey.keys()].some((name) => !OBJECTS.has(name))) throw invalidState();
  for (const [table, columns] of EXPECTED_COLUMNS) {
    if (!exactColumns(db, table, columns)) throw invalidState();
  }
  validateStructure(db);
  validateRows(db);
  return true;
}

// 建表语句：创建与备份/打开时的结构校验共用；校验比较完整语句（类型、NOT NULL、默认值、CHECK、外键）。
const TABLE_SQL = new Map([
  [TABLES.schema, `CREATE TABLE ${TABLES.schema} (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL CHECK (version > 0)
    )`],
  [TABLES.items, `CREATE TABLE ${TABLES.items} (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL CHECK (title <> '' AND title = trim(title)),
      rule TEXT NOT NULL CHECK (rule <> '' AND rule = trim(rule)),
      scope TEXT NOT NULL CHECK (scope <> '' AND scope = trim(scope)),
      forbidden TEXT NOT NULL CHECK (forbidden <> '' AND forbidden = trim(forbidden)),
      verification TEXT NOT NULL CHECK (verification <> '' AND verification = trim(verification)),
      status TEXT NOT NULL CHECK (status IN ('proposed','confirmed','retired')),
      source_input_id TEXT NOT NULL REFERENCES pm_project_inputs(id),
      confirmed_input_id TEXT REFERENCES pm_project_inputs(id),
      created_revision INTEGER NOT NULL CHECK (created_revision > 0),
      updated_revision INTEGER NOT NULL CHECK (updated_revision >= created_revision),
      CHECK ((status = 'confirmed' AND confirmed_input_id IS NOT NULL)
        OR (status <> 'confirmed' AND confirmed_input_id IS NULL))
    )`],
  [TABLES.nodes, `CREATE TABLE ${TABLES.nodes} (
      constraint_id TEXT NOT NULL REFERENCES ${TABLES.items}(id) ON DELETE CASCADE,
      node_id TEXT NOT NULL REFERENCES pm_project_nodes(id),
      position INTEGER NOT NULL CHECK (position >= 0),
      PRIMARY KEY (constraint_id,node_id),
      UNIQUE (constraint_id,position)
    )`],
  [TABLES.reviews, `CREATE TABLE ${TABLES.reviews} (
      id TEXT PRIMARY KEY,
      node_id TEXT NOT NULL REFERENCES pm_project_nodes(id),
      test TEXT NOT NULL CHECK (test <> '' AND test = trim(test)),
      assertion TEXT NOT NULL CHECK (assertion <> '' AND assertion = trim(assertion)),
      classification TEXT NOT NULL CHECK (classification IN ('implementation-defect','test-expectation-wrong','requirement-undecided','environment')),
      decision TEXT NOT NULL CHECK (decision IN ('fix-implementation','fix-test','ask-user','fix-environment')),
      state TEXT NOT NULL CHECK (state IN ('open','resolved')),
      platform TEXT,
      failure_sha TEXT CHECK (failure_sha IS NULL OR (
        length(failure_sha) = 40 AND failure_sha NOT GLOB '*[^0-9a-f]*'
      )),
      fix_sha TEXT CHECK (fix_sha IS NULL OR (
        length(fix_sha) = 40 AND fix_sha NOT GLOB '*[^0-9a-f]*'
      )),
      evidence TEXT NOT NULL DEFAULT '' CHECK (evidence = trim(evidence)),
      created_revision INTEGER NOT NULL CHECK (created_revision > 0),
      updated_revision INTEGER NOT NULL CHECK (updated_revision >= created_revision),
      CHECK (state = 'open' OR evidence <> '')
    )`],
  [TABLES.reviewLinks, `CREATE TABLE ${TABLES.reviewLinks} (
      review_id TEXT NOT NULL REFERENCES ${TABLES.reviews}(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('constraint','input')),
      target_id TEXT NOT NULL,
      position INTEGER NOT NULL CHECK (position >= 0),
      PRIMARY KEY (review_id,kind,target_id),
      UNIQUE (review_id,kind,position)
    )`],
  [TABLES.verifications, `CREATE TABLE ${TABLES.verifications} (
      id TEXT PRIMARY KEY,
      constraint_id TEXT NOT NULL REFERENCES ${TABLES.items}(id),
      node_id TEXT REFERENCES pm_project_nodes(id),
      artifact TEXT NOT NULL CHECK (artifact <> '' AND artifact = trim(artifact)),
      artifact_sha256 TEXT CHECK (artifact_sha256 IS NULL OR (
        length(artifact_sha256) = 64 AND artifact_sha256 NOT GLOB '*[^0-9a-f]*'
      )),
      method TEXT NOT NULL CHECK (method <> '' AND method = trim(method)),
      exit_code INTEGER CHECK (exit_code IS NULL OR typeof(exit_code) = 'integer'),
      result TEXT NOT NULL CHECK (result IN ('pass','fail','not-run')),
      platform TEXT NOT NULL CHECK (platform <> '' AND platform = trim(platform)),
      executor TEXT NOT NULL CHECK (executor <> '' AND executor = trim(executor)),
      sha TEXT CHECK (sha IS NULL OR (
        length(sha) = 40 AND sha NOT GLOB '*[^0-9a-f]*'
      )),
      details TEXT NOT NULL DEFAULT '' CHECK (details = trim(details)),
      created_revision INTEGER NOT NULL CHECK (created_revision > 0),
      CHECK (result <> 'pass' OR (artifact_sha256 IS NOT NULL AND exit_code IS NOT NULL))
    )`],
]);

function normalizedSql(sql) {
  return sql.trim().split(/\s+/u).join(" ");
}

function requireExactTableSql(db) {
  for (const [table, expected] of TABLE_SQL) {
    const row = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).get(table);
    if (typeof row?.sql !== "string" || normalizedSql(row.sql) !== normalizedSql(expected)) {
      throw invalidState();
    }
  }
}

function createExtension(db) {
  for (const sql of TABLE_SQL.values()) db.exec(sql);
  db.exec(`INSERT INTO ${TABLES.schema} (id,version) VALUES (1,1)`);
}

function requireInput(db, id, { user = false } = {}) {
  const row = db.prepare("SELECT kind FROM pm_project_inputs WHERE id = ?").get(id);
  if (!row) throw codedError("NOT_FOUND", "referenced input was not found");
  if (user && row.kind !== "user") {
    throw codedError("INVALID_STATE", "confirmation requires a user input");
  }
}

function requireNode(db, id) {
  if (!db.prepare("SELECT 1 AS present FROM pm_project_nodes WHERE id = ?").get(id)) {
    throw codedError("NOT_FOUND", "referenced node was not found");
  }
}

function requireConstraint(db, id) {
  const row = db.prepare(`SELECT * FROM ${TABLES.items} WHERE id = ?`).get(id);
  if (!row) throw codedError("NOT_FOUND", "constraint was not found");
  return row;
}

function requireReview(db, id) {
  const row = db.prepare(`SELECT * FROM ${TABLES.reviews} WHERE id = ?`).get(id);
  if (!row) throw codedError("NOT_FOUND", "review was not found");
  return row;
}

function replaceConstraintNodes(db, id, nodeIds) {
  for (const nodeId of nodeIds) requireNode(db, nodeId);
  db.prepare(`DELETE FROM ${TABLES.nodes} WHERE constraint_id = ?`).run(id);
  const insert = db.prepare(`
    INSERT INTO ${TABLES.nodes} (constraint_id,node_id,position) VALUES (?,?,?)
  `);
  nodeIds.forEach((nodeId, index) => insert.run(id, nodeId, index));
}

function addReviewLinks(db, reviewId, kind, ids) {
  for (const id of ids) {
    if (kind === "constraint") requireConstraint(db, id);
    else requireInput(db, id);
  }
  const insert = db.prepare(`
    INSERT INTO ${TABLES.reviewLinks} (review_id,kind,target_id,position)
    VALUES (?,?,?,?)
  `);
  ids.forEach((id, index) => insert.run(reviewId, kind, id, index));
}

export function applyConstraintChange(db, change, revision, extensionPresent, context = {}) {
  if (!extensionPresent) {
    createExtension(db);
    extensionPresent = true;
  }
  if (change.op === "constraint.add") {
    if (db.prepare(`SELECT 1 AS present FROM ${TABLES.items} WHERE id = ?`).get(change.id)) {
      throw codedError("CONFLICT", "constraint id already exists");
    }
    requireInput(db, change.sourceInputId);
    if (change.status === "confirmed") requireInput(db, change.confirmedInputId, { user: true });
    db.prepare(`
      INSERT INTO ${TABLES.items} (
        id,title,rule,scope,forbidden,verification,status,source_input_id,
        confirmed_input_id,created_revision,updated_revision
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      change.id, change.title, change.rule, change.scope, change.forbidden,
      change.verification, change.status, change.sourceInputId,
      change.confirmedInputId, revision, revision,
    );
    replaceConstraintNodes(db, change.id, change.nodeIds);
    return extensionPresent;
  }
  if (change.op === "constraint.update") {
    const current = requireConstraint(db, change.id);
    if (current.status === "retired" && change.patch.status !== "proposed") {
      throw codedError("INVALID_STATE", "retired constraints can only return to proposed");
    }
    // 安全约束的标题也会进入派工提示；移除最后一个节点会扩大为全局，均须重新确认。
    const contentChanged = ["rule", "scope", "forbidden", "verification"]
      .some((field) => Object.hasOwn(change.patch, field)) ||
      (isSecurityConstraint(current) &&
        (Object.hasOwn(change.patch, "nodeIds") || Object.hasOwn(change.patch, "title")));
    let status = Object.hasOwn(change.patch, "status") ? change.patch.status : current.status;
    let confirmedInputId = current.confirmed_input_id;
    if (status === "confirmed" && current.status !== "confirmed" &&
      !Object.hasOwn(change.patch, "confirmedInputId")) {
      throw codedError("INVALID_STATE", "confirmation requires a new user input");
    }
    if (Object.hasOwn(change.patch, "confirmedInputId")) {
      requireInput(db, change.patch.confirmedInputId, { user: true });
      // 改已确认约束的正文时，旧的确认原话不能当作对新正文的确认。
      if (contentChanged && current.status === "confirmed" &&
        change.patch.confirmedInputId === current.confirmed_input_id) {
        throw codedError("INVALID_STATE", "changed content requires a new confirmation input");
      }
      confirmedInputId = change.patch.confirmedInputId;
      if (!Object.hasOwn(change.patch, "status") && current.status !== "confirmed") {
        throw codedError("INVALID_STATE", "confirmation input requires confirmed status");
      }
    }
    if (contentChanged && current.status === "confirmed" &&
      !Object.hasOwn(change.patch, "confirmedInputId")) {
      status = "proposed";
      confirmedInputId = null;
    }
    if (status !== "confirmed") confirmedInputId = null;
    const values = {
      title: current.title,
      rule: current.rule,
      scope: current.scope,
      forbidden: current.forbidden,
      verification: current.verification,
    };
    for (const field of Object.keys(values)) {
      if (Object.hasOwn(change.patch, field)) values[field] = change.patch[field];
    }
    db.prepare(`
      UPDATE ${TABLES.items}
      SET title = ?, rule = ?, scope = ?, forbidden = ?, verification = ?,
          status = ?, confirmed_input_id = ?, updated_revision = ?
      WHERE id = ?
    `).run(
      values.title, values.rule, values.scope, values.forbidden,
      values.verification, status, confirmedInputId, revision, change.id,
    );
    if (Object.hasOwn(change.patch, "nodeIds")) {
      replaceConstraintNodes(db, change.id, change.patch.nodeIds);
    }
    return extensionPresent;
  }
  if (change.op === "review.add") {
    if (db.prepare(`SELECT 1 AS present FROM ${TABLES.reviews} WHERE id = ?`).get(change.id)) {
      throw codedError("CONFLICT", "review id already exists");
    }
    requireNode(db, change.nodeId);
    db.prepare(`
      INSERT INTO ${TABLES.reviews} (
        id,node_id,test,assertion,classification,decision,state,platform,
        failure_sha,fix_sha,evidence,created_revision,updated_revision
      ) VALUES (?,?,?,?,?,?,'open',?,?,NULL,?,?,?)
    `).run(
      change.id, change.nodeId, change.test, change.assertion,
      change.classification, change.decision, change.platform,
      change.failureSha, change.evidence, revision, revision,
    );
    addReviewLinks(db, change.id, "constraint", change.constraintIds);
    addReviewLinks(db, change.id, "input", change.inputIds);
    return extensionPresent;
  }
  if (change.op === "review.update") {
    const current = requireReview(db, change.id);
    if (current.state === "resolved" &&
      Object.keys(change.patch).some((field) => field !== "evidence")) {
      throw codedError("INVALID_STATE", "resolved reviews only allow evidence updates");
    }
    const classification = change.patch.classification ?? current.classification;
    const decision = change.patch.decision ?? current.decision;
    if (!validDecision(classification, decision)) {
      throw codedError("INVALID_STATE", "review classification and decision conflict");
    }
    const evidence = change.patch.evidence ?? current.evidence;
    const state = change.patch.state ?? current.state;
    if (state === "resolved" && evidence.length === 0) {
      throw codedError("INVALID_STATE", "resolved reviews require evidence");
    }
    db.prepare(`
      UPDATE ${TABLES.reviews}
      SET classification = ?, decision = ?, state = ?, platform = ?, fix_sha = ?,
          evidence = ?, updated_revision = ?
      WHERE id = ?
    `).run(
      classification, decision, state,
      Object.hasOwn(change.patch, "platform") ? change.patch.platform : current.platform,
      Object.hasOwn(change.patch, "fixSha") ? change.patch.fixSha : current.fix_sha,
      evidence, revision, change.id,
    );
    return extensionPresent;
  }
  if (change.op === "verification.add") {
    // 自报不算：pass只能由执行器通道（delivery.verify实际运行后）记录；普通批次只能记fail或not-run。
    if (change.result === "pass" && context.trustedVerification !== true) {
      throw codedError("INVALID_STATE", "pass verifications can only be recorded by delivery.verify");
    }
    if (db.prepare(`SELECT 1 AS present FROM ${TABLES.verifications} WHERE id = ?`).get(change.id)) {
      throw codedError("CONFLICT", "verification id already exists");
    }
    requireConstraint(db, change.constraintId);
    if (change.nodeId !== null) requireNode(db, change.nodeId);
    db.prepare(`
      INSERT INTO ${TABLES.verifications} (
        id,constraint_id,node_id,artifact,artifact_sha256,method,exit_code,result,
        platform,executor,sha,details,created_revision
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      change.id, change.constraintId, change.nodeId, change.artifact,
      change.artifactSha256, change.method, change.exitCode, change.result,
      change.platform, change.executor, change.sha, change.details, revision,
    );
    return extensionPresent;
  }
  throw codedError("INVALID_ARGUMENT", "change operation is invalid");
}

function linksByOwner(db, table, ownerColumn, targetColumn) {
  const result = new Map();
  for (const row of db.prepare(`
    SELECT ${ownerColumn} AS owner, ${targetColumn} AS target
    FROM ${table}
    ORDER BY ${ownerColumn} COLLATE BINARY ASC, position ASC
  `).all()) {
    if (!result.has(row.owner)) result.set(row.owner, []);
    result.get(row.owner).push(row.target);
  }
  return result;
}

function constraintObject(row, nodes) {
  return {
    id: row.id,
    title: row.title,
    rule: row.rule,
    scope: row.scope,
    forbidden: row.forbidden,
    verification: row.verification,
    status: row.status,
    sourceInputId: row.source_input_id,
    confirmedInputId: row.confirmed_input_id,
    createdRevision: row.created_revision,
    updatedRevision: row.updated_revision,
    nodeIds: [...(nodes.get(row.id) ?? [])],
  };
}

function reviewObject(row, constraintLinks, inputLinks) {
  return {
    id: row.id,
    nodeId: row.node_id,
    test: row.test,
    assertion: row.assertion,
    classification: row.classification,
    decision: row.decision,
    state: row.state,
    platform: row.platform,
    failureSha: row.failure_sha,
    fixSha: row.fix_sha,
    evidence: row.evidence,
    createdRevision: row.created_revision,
    updatedRevision: row.updated_revision,
    constraintIds: [...(constraintLinks.get(row.id) ?? [])],
    inputIds: [...(inputLinks.get(row.id) ?? [])],
  };
}

function verificationObject(row) {
  return {
    id: row.id,
    constraintId: row.constraint_id,
    nodeId: row.node_id,
    artifact: row.artifact,
    artifactSha256: row.artifact_sha256,
    method: row.method,
    exitCode: row.exit_code,
    result: row.result,
    platform: row.platform,
    executor: row.executor,
    sha: row.sha,
    details: row.details,
    createdRevision: row.created_revision,
  };
}

function ancestorIds(db, nodeId) {
  requireNode(db, nodeId);
  const result = [];
  const seen = new Set();
  let current = nodeId;
  while (current !== null) {
    if (seen.has(current)) throw invalidState("plan tree contains a cycle");
    seen.add(current);
    result.push(current);
    const row = db.prepare("SELECT parent_id FROM pm_project_nodes WHERE id = ?").get(current);
    current = row.parent_id;
  }
  return result;
}

export function readConstraints(db, options, extensionPresent) {
  if (!extensionPresent) return [];
  const clauses = [];
  const parameters = [];
  if (options.status !== null) {
    clauses.push("i.status = ?");
    parameters.push(options.status);
  }
  if (options.nodeId !== null) {
    const ids = ancestorIds(db, options.nodeId);
    clauses.push(`(EXISTS (
      SELECT 1 FROM ${TABLES.nodes} n
      WHERE n.constraint_id = i.id
        AND n.node_id IN (${ids.map(() => "?").join(",")})
    ) OR (i.status = 'confirmed' AND i.id GLOB ? AND NOT EXISTS (
      SELECT 1 FROM ${TABLES.nodes} n WHERE n.constraint_id = i.id
    )))`);
    parameters.push(...ids, `${SECURITY_PREFIX}*`);
  }
  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
  const rows = db.prepare(`
    SELECT i.* FROM ${TABLES.items} i
    ${where}
    ORDER BY i.id COLLATE BINARY ASC
  `).all(...parameters);
  const nodes = linksByOwner(db, TABLES.nodes, "constraint_id", "node_id");
  return rows.map((row) => constraintObject(row, nodes));
}

export function readConstraint(db, id, extensionPresent) {
  if (!extensionPresent) throw codedError("NOT_FOUND", "constraint was not found");
  const row = requireConstraint(db, id);
  const nodes = linksByOwner(db, TABLES.nodes, "constraint_id", "node_id");
  const latest = db.prepare(`
    SELECT v.* FROM ${TABLES.verifications} v
    WHERE v.constraint_id = ?
      AND NOT EXISTS (
        SELECT 1 FROM ${TABLES.verifications} newer
        WHERE newer.constraint_id = v.constraint_id
          AND newer.platform = v.platform
          AND (
            newer.created_revision > v.created_revision
            OR (newer.created_revision = v.created_revision AND newer.rowid > v.rowid)
          )
      )
    ORDER BY v.platform COLLATE BINARY ASC
  `).all(id);
  return {
    ...constraintObject(row, nodes),
    latestVerifications: latest.map(verificationObject),
  };
}

export function readReviews(db, options, extensionPresent) {
  if (!extensionPresent) return [];
  const clauses = [];
  const parameters = [];
  if (options.nodeId !== null) {
    clauses.push("node_id = ?");
    parameters.push(options.nodeId);
  }
  if (options.state !== null) {
    clauses.push("state = ?");
    parameters.push(options.state);
  }
  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
  const rows = db.prepare(`
    SELECT * FROM ${TABLES.reviews}
    ${where}
    ORDER BY created_revision ASC, id COLLATE BINARY ASC
  `).all(...parameters);
  const constraintLinks = new Map();
  const inputLinks = new Map();
  for (const row of db.prepare(`
    SELECT review_id,kind,target_id
    FROM ${TABLES.reviewLinks}
    ORDER BY review_id COLLATE BINARY ASC, kind ASC, position ASC
  `).all()) {
    const target = row.kind === "constraint" ? constraintLinks : inputLinks;
    if (!target.has(row.review_id)) target.set(row.review_id, []);
    target.get(row.review_id).push(row.target_id);
  }
  return rows.map((row) => reviewObject(row, constraintLinks, inputLinks));
}

export function readVerifications(db, options, extensionPresent) {
  if (!extensionPresent) return [];
  const clauses = [];
  const parameters = [];
  if (options.constraintId !== null) {
    clauses.push("constraint_id = ?");
    parameters.push(options.constraintId);
  }
  if (options.nodeId !== null) {
    clauses.push("node_id = ?");
    parameters.push(options.nodeId);
  }
  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
  return db.prepare(`
    SELECT * FROM ${TABLES.verifications}
    ${where}
    ORDER BY created_revision ASC, id COLLATE BINARY ASC
  `).all(...parameters).map(verificationObject);
}
