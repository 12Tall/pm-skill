import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readErSnapshot } from "../src/er-snapshot.js";
import {
  layoutErDiagram,
  renderErHtml,
} from "../src/er-view.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/html-cli.js", import.meta.url));
const GENERATED_AT = "2026-01-02T03:04:05.000Z";
const ER_MARKER = "<!-- pm-skill:er-html v1 -->";

function temporaryDirectory(t, prefix = "pm-er-view-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function database(t, schema, prefix = "pm-er-db-") {
  const directory = temporaryDirectory(t, prefix);
  const file = join(directory, "schema.sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec(schema);
  } finally {
    db.close();
  }
  return { directory, file };
}

function fileHash(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function exactKeys(value, expected) {
  assert.deepEqual(Object.keys(value).sort(), [...expected].sort());
}

function utf8Sorted(values) {
  return [...values].sort((left, right) =>
    Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")),
  );
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 30000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function parseLine(text) {
  const value = text.trim();
  assert.notEqual(value, "");
  assert.equal(value.split("\n").length, 1);
  return JSON.parse(value);
}

function assertFailure(result, code) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseLine(result.stderr);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  return payload;
}

function render(snapshot) {
  return renderErHtml(snapshot, { generatedAt: GENERATED_AT });
}

function findTable(snapshot, name) {
  return snapshot.tables.find((table) => table.name === name);
}

function findColumn(table, name) {
  return table.columns?.find((column) => column.name === name);
}

function geometryRectanglesOverlap(left, right) {
  return (
    left.x < right.x + right.width &&
    right.x < left.x + left.width &&
    left.y < right.y + right.height &&
    right.y < left.y + left.height
  );
}

function segmentCrossesRectangle(first, second, rectangle) {
  if (first.y === second.y) {
    const left = Math.min(first.x, second.x);
    const right = Math.max(first.x, second.x);
    return (
      first.y > rectangle.y &&
      first.y < rectangle.y + rectangle.height &&
      right > rectangle.x &&
      left < rectangle.x + rectangle.width
    );
  }
  if (first.x === second.x) {
    const top = Math.min(first.y, second.y);
    const bottom = Math.max(first.y, second.y);
    return (
      first.x > rectangle.x &&
      first.x < rectangle.x + rectangle.width &&
      bottom > rectangle.y &&
      top < rectangle.y + rectangle.height
    );
  }
  return true;
}

function htmlNumberAttribute(source, name) {
  const value = new RegExp(`${name}="([-\\d.]+)"`, "u").exec(source)?.[1];
  assert.notEqual(value, undefined, `${name} is missing`);
  const number = Number(value);
  assert.equal(Number.isFinite(number), true, `${name} is not finite`);
  return number;
}

function layoutInputFromHtml(html) {
  const nodeTags = [...html.matchAll(/<g class="er-node"[^>]*>/gu)].map(
    ([source]) => source,
  );
  const edgeTags = [...html.matchAll(/<g class="er-edge [^"]+"[^>]*>/gu)].map(
    ([source]) => source,
  );
  return {
    nodes: nodeTags.map((source, order) => ({
      id: htmlNumberAttribute(source, "data-table-index"),
      order,
      width: htmlNumberAttribute(source, "data-node-width"),
      height: htmlNumberAttribute(source, "data-node-height"),
    })),
    edges: edgeTags.map((source, order) => {
      const id = /data-relation-id="([^"]+)"/u.exec(source)?.[1];
      assert.ok(id);
      const to = htmlNumberAttribute(source, "data-to-index");
      return {
        id,
        order,
        from: htmlNumberAttribute(source, "data-from-index"),
        to: to < 0 ? null : to,
        fromY: htmlNumberAttribute(source, "data-from-y"),
        toY: htmlNumberAttribute(source, "data-to-y"),
        labelWidth: htmlNumberAttribute(source, "data-label-width"),
        labelHeight: htmlNumberAttribute(source, "data-label-height"),
      };
    }),
  };
}

function assertSoundLayout(input) {
  const before = structuredClone(input);
  const layout = layoutErDiagram(input);
  assert.deepEqual(input, before);
  assert.deepEqual(layoutErDiagram(structuredClone(input)), layout);
  assert.equal(layout.nodes.length, input.nodes.length);
  assert.equal(layout.edges.length, input.edges.length);
  assert.ok(Number.isFinite(layout.width) && layout.width > 0);
  assert.ok(Number.isFinite(layout.height) && layout.height > 0);

  const nodeById = new Map(layout.nodes.map((node) => [node.id, node]));
  const edgeInputById = new Map(input.edges.map((edge) => [edge.id, edge]));
  for (let left = 0; left < layout.nodes.length; left += 1) {
    for (let right = left + 1; right < layout.nodes.length; right += 1) {
      assert.equal(
        geometryRectanglesOverlap(layout.nodes[left], layout.nodes[right]),
        false,
        `nodes ${layout.nodes[left].id} and ${layout.nodes[right].id} overlap`,
      );
    }
  }

  for (let left = 0; left < layout.edges.length; left += 1) {
    const edge = layout.edges[left];
    const source = edgeInputById.get(edge.id);
    assert.ok(source);
    assert.ok(edge.points.length >= 2);
    assert.equal(edge.path.startsWith("M "), true);
    for (const node of layout.nodes) {
      assert.equal(
        geometryRectanglesOverlap(edge.label, node),
        false,
        `label ${edge.id} overlaps node ${node.id}`,
      );
    }
    for (let right = left + 1; right < layout.edges.length; right += 1) {
      assert.equal(
        geometryRectanglesOverlap(edge.label, layout.edges[right].label),
        false,
        `labels ${edge.id} and ${layout.edges[right].id} overlap`,
      );
    }
    for (let index = 1; index < edge.points.length; index += 1) {
      const first = edge.points[index - 1];
      const second = edge.points[index];
      assert.ok(
        first.x === second.x || first.y === second.y,
        `edge ${edge.id} is not orthogonal`,
      );
      for (const node of layout.nodes) {
        if (node.id === source.from || node.id === source.to) continue;
        assert.equal(
          segmentCrossesRectangle(first, second, node),
          false,
          `edge ${edge.id} crosses unrelated node ${node.id}`,
        );
      }
    }
    const sourceNode = nodeById.get(source.from);
    assert.equal(edge.points[0].y, sourceNode.y + source.fromY);
    if (source.to !== null) {
      const targetNode = nodeById.get(source.to);
      assert.equal(edge.points.at(-1).y, targetNode.y + source.toY);
    }
  }
  assert.equal(
    new Set(layout.edges.map(({ path }) => path)).size,
    layout.edges.length,
    "parallel edges must have distinct geometry",
  );

  const xValues = [
    ...layout.nodes.flatMap((node) => [node.x, node.x + node.width]),
    ...layout.edges.flatMap((edge) => [
      ...edge.points.map(({ x }) => x),
      edge.label.x,
      edge.label.x + edge.label.width,
    ]),
  ];
  const yValues = [
    ...layout.nodes.flatMap((node) => [node.y, node.y + node.height]),
    ...layout.edges.flatMap((edge) => [
      ...edge.points.map(({ y }) => y),
      edge.label.y,
      edge.label.y + edge.label.height,
    ]),
  ];
  if (layout.isolatedLabel !== null) {
    xValues.push(layout.isolatedLabel.x, layout.isolatedLabel.x + 72);
    yValues.push(layout.isolatedLabel.y - 18, layout.isolatedLabel.y);
  }
  const margins = [
    Math.min(...xValues),
    Math.min(...yValues),
    layout.width - Math.max(...xValues),
    layout.height - Math.max(...yValues),
  ];
  for (const margin of margins) {
    assert.ok(margin >= 0 && margin <= 40, `layout margin ${margin} is outside 0..40`);
  }
  return layout;
}

function richSnapshotFixture(t) {
  const fixture = database(
    t,
    `
      CREATE TABLE ordinary_pk (
        code TEXT PRIMARY KEY,
        untyped,
        payload TEXT DEFAULT 'DEFAULT-MUST-NOT-LEAK'
      );
      INSERT INTO ordinary_pk(code, untyped, payload)
      VALUES ('ROW-MUST-NOT-LEAK', 'ROW-VALUE-MUST-NOT-LEAK', 'ROW-PAYLOAD-MUST-NOT-LEAK');
      CREATE TRIGGER trigger_must_not_leak AFTER INSERT ON ordinary_pk
      BEGIN
        SELECT raise(ignore);
      END;

      CREATE TABLE alias_pk (
        id INTEGER PRIMARY KEY,
        value TEXT
      );
      CREATE TABLE without_rowid (
        a TEXT,
        b TEXT,
        PRIMARY KEY (a, b)
      ) WITHOUT ROWID;
      CREATE TABLE strict_pk (
        id TEXT PRIMARY KEY,
        value ANY
      ) STRICT;
      CREATE TABLE parent (
        tenant TEXT,
        code INTEGER,
        display TEXT GENERATED ALWAYS AS (tenant || code) STORED,
        PRIMARY KEY (tenant, code),
        UNIQUE (code, tenant),
        UNIQUE (display)
      );
      CREATE TABLE child (
        parent_tenant TEXT,
        parent_code INTEGER,
        note TEXT,
        UNIQUE (parent_code, parent_tenant),
        FOREIGN KEY (parent_tenant, parent_code)
          REFERENCES parent(tenant, code)
          ON UPDATE CASCADE ON DELETE SET NULL
      );
      CREATE UNIQUE INDEX child_expression_unique
        ON child ((parent_code + 1));
      CREATE UNIQUE INDEX child_partial_unique
        ON child (note) WHERE note IS NOT NULL;
      CREATE TABLE implicit_target (
        tenant TEXT,
        code INTEGER,
        FOREIGN KEY (tenant, code) REFERENCES parent
      );
      CREATE TABLE profile (
        alias_id INTEGER UNIQUE REFERENCES alias_pk(id)
      );
      CREATE TABLE broken (
        missing_id INTEGER REFERENCES missing_parent(id)
      );
      CREATE TABLE isolated (value TEXT);
      CREATE VIEW parent_view AS SELECT tenant, code FROM parent;
    `,
    "pm-er-rich-",
  );
  const forceMissingModule =
    process.env.PM_ER_TEST_FORCE_MISSING_MODULE === "1";
  const db = new DatabaseSync(fixture.file);
  let virtualColumnsKnown = !forceMissingModule;
  try {
    if (!forceMissingModule) {
      try {
        db.exec("CREATE VIRTUAL TABLE docs USING fts5(body)");
      } catch (error) {
        if (!/no such module:\s*fts5/iu.test(String(error?.message ?? ""))) {
          throw error;
        }
        virtualColumnsKnown = false;
      }
    }
    if (!virtualColumnsKnown) {
      if (typeof db.enableDefensive === "function") db.enableDefensive(false);
      const schemaVersion = db.prepare("PRAGMA schema_version").get().schema_version;
      const moduleName = forceMissingModule ? "pm_er_missing_module" : "fts5";
      db.exec("PRAGMA writable_schema = ON");
      try {
        db.prepare(
          `INSERT INTO sqlite_schema(type, name, tbl_name, rootpage, sql)
           VALUES('table', 'docs', 'docs', 0, ?)`,
        ).run(`CREATE VIRTUAL TABLE docs USING ${moduleName}(body)`);
      } finally {
        db.exec("PRAGMA writable_schema = OFF");
      }
      db.exec(`PRAGMA schema_version = ${schemaVersion + 1}`);
    }
  } finally {
    db.close();
  }
  return { ...fixture, virtualColumnsKnown };
}

function manualSnapshot() {
  const hostileTable = "child</script>\u202E";
  return {
    contract: "pm.er-snapshot",
    version: 1,
    name: "database</script>\u0000\u202E.sqlite",
    excluded: 2,
    views: ["view<&>"],
    tables: [
      {
        name: hostileTable,
        kind: "table",
        columns: [
          { name: "id", type: "INTEGER", nullable: false, primaryKey: 1, generated: false },
          { name: "parent_id", type: "INTEGER", nullable: true, primaryKey: null, generated: false },
          { name: "required_parent", type: "INTEGER", nullable: false, primaryKey: null, generated: false },
          { name: "missing_id", type: "INTEGER", nullable: true, primaryKey: null, generated: false },
          { name: "self_id", type: "INTEGER", nullable: true, primaryKey: null, generated: false },
          { name: "generated<&>", type: "TEXT</style>", nullable: true, primaryKey: null, generated: true },
        ],
        uniques: [["parent_id"]],
      },
      {
        name: "parent",
        kind: "table",
        columns: [
          { name: "id", type: "INTEGER", nullable: false, primaryKey: 1, generated: false },
          { name: "child_id", type: "INTEGER", nullable: true, primaryKey: null, generated: false },
        ],
        uniques: [],
      },
      {
        name: "isolated",
        kind: "table",
        columns: [{ name: "value", type: "", nullable: true, primaryKey: null, generated: false }],
        uniques: [],
      },
      {
        name: "unknown_virtual",
        kind: "virtual",
        columns: null,
        uniques: [],
      },
    ],
    foreignKeys: [
      {
        from: hostileTable,
        columns: ["parent_id"],
        to: "parent",
        toColumns: ["id"],
        resolved: true,
        nullable: true,
        childUnique: true,
        onUpdate: "CASCADE",
        onDelete: "SET NULL",
      },
      {
        from: hostileTable,
        columns: ["required_parent"],
        to: "parent",
        toColumns: ["id"],
        resolved: true,
        nullable: false,
        childUnique: false,
        onUpdate: "NO ACTION",
        onDelete: "RESTRICT",
      },
      {
        from: "parent",
        columns: ["child_id"],
        to: hostileTable,
        toColumns: ["id"],
        resolved: true,
        nullable: true,
        childUnique: false,
        onUpdate: "NO ACTION",
        onDelete: "NO ACTION",
      },
      {
        from: hostileTable,
        columns: ["self_id"],
        to: hostileTable,
        toColumns: ["id"],
        resolved: true,
        nullable: true,
        childUnique: false,
        onUpdate: "NO ACTION",
        onDelete: "NO ACTION",
      },
      {
        from: hostileTable,
        columns: ["missing_id"],
        to: "missing_table",
        toColumns: ["id"],
        resolved: false,
        nullable: true,
        childUnique: false,
        onUpdate: "NO ACTION",
        onDelete: "NO ACTION",
      },
    ],
    logicalRelations: [
      {
        from: hostileTable,
        columns: ["parent_id"],
        to: "parent",
        toColumns: ["id"],
        label: "logical </script><img onerror=x> **md** \u202E",
      },
    ],
  };
}

test("readErSnapshot returns the exact schema-only v1 shape with SQLite nullability, keys, uniques, views, virtual tables, and relations", (t) => {
  const fixture = richSnapshotFixture(t);
  const beforeHash = fileHash(fixture.file);
  const snapshot = readErSnapshot({
    dbFile: fixture.file,
    relations: {
      version: 1,
      relations: [
        {
          from: "CHILD",
          columns: ["parent_tenant"],
          to: "PARENT",
          toColumns: ["tenant"],
          label: "logical ownership",
        },
      ],
    },
    exclude: [],
  });
  assert.equal(fileHash(fixture.file), beforeHash);
  exactKeys(snapshot, [
    "contract",
    "version",
    "name",
    "excluded",
    "views",
    "tables",
    "foreignKeys",
    "logicalRelations",
  ]);
  assert.equal(snapshot.contract, "pm.er-snapshot");
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.name, "schema.sqlite");
  assert.equal(snapshot.excluded, 0);
  assert.deepEqual(snapshot.views, ["parent_view"]);
  assert.deepEqual(
    snapshot.tables.map(({ name }) => name),
    utf8Sorted(snapshot.tables.map(({ name }) => name)),
  );
  assert.equal(snapshot.tables.some(({ name }) => name.startsWith("sqlite_")), false);

  for (const table of snapshot.tables) {
    exactKeys(table, ["name", "kind", "columns", "uniques"]);
    for (const column of table.columns ?? []) {
      exactKeys(column, ["name", "type", "nullable", "primaryKey", "generated"]);
    }
  }

  assert.equal(findColumn(findTable(snapshot, "ordinary_pk"), "code").nullable, true);
  assert.equal(findColumn(findTable(snapshot, "ordinary_pk"), "untyped").type, "");
  assert.equal(findColumn(findTable(snapshot, "alias_pk"), "id").nullable, false);
  assert.equal(findColumn(findTable(snapshot, "without_rowid"), "a").nullable, false);
  assert.equal(findColumn(findTable(snapshot, "without_rowid"), "b").nullable, false);
  assert.equal(findColumn(findTable(snapshot, "strict_pk"), "id").nullable, false);
  assert.equal(findColumn(findTable(snapshot, "parent"), "display").generated, true);
  assert.deepEqual(findTable(snapshot, "parent").uniques, [
    ["code", "tenant"],
    ["display"],
  ]);
  assert.deepEqual(findTable(snapshot, "child").uniques, [
    ["parent_code", "parent_tenant"],
  ]);

  const docs = findTable(snapshot, "docs");
  assert.equal(docs.kind, "virtual");
  if (fixture.virtualColumnsKnown) {
    assert.deepEqual(docs.columns.map(({ name }) => name), ["body"]);
    assert.equal(snapshot.tables.some(({ name }) => name.startsWith("docs_")), false);
  } else {
    assert.equal(docs.columns, null);
  }

  const child = snapshot.foreignKeys.find(({ from }) => from === "child");
  assert.deepEqual(child.columns, ["parent_tenant", "parent_code"]);
  assert.deepEqual(child.toColumns, ["tenant", "code"]);
  assert.equal(child.resolved, true);
  assert.equal(child.nullable, true);
  assert.equal(child.childUnique, true);
  assert.equal(child.onUpdate, "CASCADE");
  assert.equal(child.onDelete, "SET NULL");

  const implicit = snapshot.foreignKeys.find(({ from }) => from === "implicit_target");
  assert.deepEqual(implicit.toColumns, ["tenant", "code"]);
  assert.equal(implicit.resolved, true);
  const profile = snapshot.foreignKeys.find(({ from }) => from === "profile");
  assert.equal(profile.childUnique, true);
  const broken = snapshot.foreignKeys.find(({ from }) => from === "broken");
  assert.equal(broken.resolved, false);
  assert.deepEqual(broken.toColumns, ["id"]);

  assert.deepEqual(snapshot.logicalRelations, [
    {
      from: "child",
      columns: ["parent_tenant"],
      to: "parent",
      toColumns: ["tenant"],
      label: "logical ownership",
    },
  ]);
  const serialized = JSON.stringify(snapshot);
  for (const forbidden of [
    "ROW-MUST-NOT-LEAK",
    "ROW-VALUE-MUST-NOT-LEAK",
    "ROW-PAYLOAD-MUST-NOT-LEAK",
    "DEFAULT-MUST-NOT-LEAK",
    "trigger_must_not_leak",
    "CREATE TABLE",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `snapshot leaked ${forbidden}`);
  }
});

test("an omitted target column on a missing table stays unresolved with null target columns", (t) => {
  const fixture = database(
    t,
    `CREATE TABLE child(parent_id INTEGER REFERENCES missing_parent);`,
    "pm-er-missing-implicit-",
  );
  const snapshot = readErSnapshot({ dbFile: fixture.file });
  assert.deepEqual(snapshot.foreignKeys, [
    {
      from: "child",
      columns: ["parent_id"],
      to: "missing_parent",
      toColumns: null,
      resolved: false,
      nullable: true,
      childUnique: false,
      onUpdate: "NO ACTION",
      onDelete: "NO ACTION",
    },
  ]);
});

test("pure ER geometry layers the observed 13-table shape, uses column ports, repacks a filtered subset, and keeps details collapsed", (t) => {
  const fixture = database(
    t,
    `
      CREATE TABLE inputs(id INTEGER PRIMARY KEY);
      CREATE TABLE nodes(
        id INTEGER PRIMARY KEY,
        parent_id INTEGER REFERENCES nodes(id)
      );
      CREATE TABLE questions(
        id INTEGER PRIMARY KEY,
        created_input_id INTEGER REFERENCES inputs(id),
        updated_input_id INTEGER REFERENCES inputs(id)
      );
      CREATE TABLE node_questions(
        node_id INTEGER REFERENCES nodes(id),
        question_id INTEGER REFERENCES questions(id),
        PRIMARY KEY(node_id, question_id)
      );
      CREATE TABLE workload_proposals(
        id INTEGER PRIMARY KEY,
        scope_input_id INTEGER REFERENCES inputs(id),
        estimate_input_id INTEGER REFERENCES inputs(id),
        decision_input_id INTEGER REFERENCES inputs(id)
      );
      CREATE TABLE facts(
        id INTEGER PRIMARY KEY,
        input_id INTEGER REFERENCES inputs(id)
      );
      CREATE TABLE evidence(
        id INTEGER PRIMARY KEY,
        fact_id INTEGER REFERENCES facts(id)
      );
      CREATE TABLE projects(id INTEGER PRIMARY KEY);
      CREATE TABLE sources(id INTEGER PRIMARY KEY);
      CREATE TABLE clarifications(id INTEGER PRIMARY KEY);
      CREATE TABLE revisions(id INTEGER PRIMARY KEY);
      CREATE TABLE settings(id INTEGER PRIMARY KEY);
      CREATE TABLE audit(id INTEGER PRIMARY KEY);
    `,
    "pm-er-observed-layout-",
  );
  const snapshot = readErSnapshot({ dbFile: fixture.file });
  assert.equal(snapshot.tables.length, 13);
  assert.equal(snapshot.foreignKeys.length, 10);
  const html = render(snapshot);
  const input = layoutInputFromHtml(html);
  const layout = assertSoundLayout(input);
  const indexByName = new Map(
    snapshot.tables.map((table, index) => [table.name, index]),
  );
  const nodeById = new Map(layout.nodes.map((node) => [node.id, node]));
  for (const relation of snapshot.foreignKeys) {
    if (relation.from === relation.to) continue;
    assert.ok(
      nodeById.get(indexByName.get(relation.from)).x <
        nodeById.get(indexByName.get(relation.to)).x,
      `${relation.from} was not placed left of ${relation.to}`,
    );
  }

  const visibleNames = new Set(["inputs", "questions", "workload_proposals"]);
  const visibleIds = new Set(
    [...visibleNames].map((name) => indexByName.get(name)),
  );
  const filteredInput = {
    nodes: input.nodes.filter(({ id }) => visibleIds.has(id)),
    edges: input.edges.filter(
      ({ from, to }) => visibleIds.has(from) && (to === null || visibleIds.has(to)),
    ),
  };
  const filtered = assertSoundLayout(filteredInput);
  assert.ok(filtered.width < layout.width || filtered.height < layout.height);

  const details = [...html.matchAll(/<details class="table-item"([^>]*)>/gu)];
  assert.equal(details.length, 13);
  assert.equal(details.some((match) => /\sopen(?:\s|>)/u.test(match[1])), false);
  assert.match(html, /data-expand-details/u);
  assert.match(html, /data-collapse-details/u);
  const script = html.match(/<script>([\s\S]*?)<\/script>/u)?.[1] ?? "";
  assert.match(script, /relayoutGraph/u);
  assert.match(script, /layoutErDiagram/u);
});

test("pure ER geometry handles generated cycles, self references, parallel edges, spanning edges, isolated nodes, and 60 tables", () => {
  const nodes = Array.from({ length: 60 }, (_, index) => ({
    id: index,
    order: index,
    width: 220 + (index % 5) * 19,
    height: 73 + (index % 6) * 19,
  }));
  const edges = [];
  const add = (from, to, overrides = {}) => {
    edges.push({
      id: `edge-${edges.length}`,
      order: edges.length,
      from,
      to,
      fromY: overrides.fromY ?? 46,
      toY: overrides.toY ?? 46,
      labelWidth: overrides.labelWidth ?? 44,
      labelHeight: 18,
    });
  };
  add(0, 1);
  add(1, 2);
  add(2, 0);
  add(3, 3);
  add(3, 3, { fromY: 65, toY: 46 });
  for (let index = 0; index < 6; index += 1) {
    add(4, 5, {
      fromY: 46 + (index % 2) * 19,
      toY: 46,
      labelWidth: 48 + index * 7,
    });
  }
  for (let index = 6; index < 40; index += 1) add(index, index + 1);
  add(6, 20, { labelWidth: 170 });
  add(12, 32, { labelWidth: 150 });
  add(35, 10, { labelWidth: 120 });
  add(41, 42);
  add(42, 43);
  add(43, 41);
  add(44, null, { labelWidth: 92 });

  const input = { nodes, edges };
  const layout = assertSoundLayout(input);
  assert.equal(layout.nodes.length, 60);
  assert.ok(layout.nodes.some(({ connected }) => !connected));
  assert.ok(layout.nodes.some(({ connected }) => connected));
  const nodeById = new Map(layout.nodes.map((node) => [node.id, node]));
  for (let index = 6; index < 39; index += 1) {
    assert.ok(nodeById.get(index).x < nodeById.get(index + 1).x);
  }
});

test("exclusions use SQLite ASCII case matching, count unique tables, and remove both physical and logical relations without leaking the table name", (t) => {
  const fixture = database(
    t,
    `
      CREATE TABLE SecretTable(id INTEGER PRIMARY KEY);
      CREATE TABLE public_table(secret_id INTEGER REFERENCES SecretTable(id));
      CREATE TABLE keep_table(id INTEGER PRIMARY KEY);
    `,
    "pm-er-exclude-",
  );
  const snapshot = readErSnapshot({
    dbFile: fixture.file,
    exclude: ["secrettable", "SECRETTABLE"],
    relations: {
      version: 1,
      relations: [
        {
          from: "public_table",
          columns: ["secret_id"],
          to: "SecretTable",
          toColumns: ["id"],
        },
      ],
    },
  });
  assert.equal(snapshot.excluded, 1);
  assert.deepEqual(snapshot.tables.map(({ name }) => name), ["keep_table", "public_table"]);
  assert.deepEqual(snapshot.foreignKeys, []);
  assert.deepEqual(snapshot.logicalRelations, []);
  assert.equal(JSON.stringify(snapshot).includes("SecretTable"), false);
  assert.throws(
    () => readErSnapshot({ dbFile: fixture.file, exclude: ["missing"] }),
    (error) => error?.code === "NOT_FOUND",
  );
});

test("logical relation and API validation are closed, bounded, canonical, and reject unknown tables or columns", (t) => {
  const fixture = database(
    t,
    `CREATE TABLE Alpha(ID INTEGER PRIMARY KEY, Value TEXT); CREATE TABLE Beta(alpha_id INTEGER);`,
    "pm-er-relations-",
  );
  const valid = readErSnapshot({
    dbFile: fixture.file,
    relations: {
      version: 1,
      relations: [
        {
          from: "beta",
          columns: ["ALPHA_ID"],
          to: "alpha",
          toColumns: ["id"],
        },
      ],
    },
  });
  assert.deepEqual(valid.logicalRelations, [
    {
      from: "Beta",
      columns: ["alpha_id"],
      to: "Alpha",
      toColumns: ["ID"],
      label: "",
    },
  ]);

  const invalidRelations = [
    null,
    {},
    { version: 2, relations: [] },
    { version: 1, relations: [], extra: true },
    { version: 1, relations: [{ from: "Beta", columns: ["alpha_id"], to: "Alpha", toColumns: ["ID"], extra: true }] },
    { version: 1, relations: [{ from: "missing", columns: ["x"], to: "Alpha", toColumns: ["ID"] }] },
    { version: 1, relations: [{ from: "Beta", columns: ["missing"], to: "Alpha", toColumns: ["ID"] }] },
    { version: 1, relations: [{ from: "Beta", columns: ["alpha_id"], to: "Alpha", toColumns: ["ID", "Value"] }] },
    { version: 1, relations: [{ from: "Beta", columns: [], to: "Alpha", toColumns: [] }] },
    { version: 1, relations: [{ from: "Beta", columns: ["alpha_id"], to: "Alpha", toColumns: ["ID"], label: "x".repeat(201) }] },
  ];
  for (const relations of invalidRelations) {
    assert.throws(
      () => readErSnapshot({ dbFile: fixture.file, relations }),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
  }
  for (const options of [
    null,
    [],
    {},
    { dbFile: fixture.file, extra: true },
    { dbFile: fixture.file, exclude: null },
  ]) {
    assert.throws(
      () => readErSnapshot(options),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
  }
});

test("database path validation rejects missing files, directories, symbolic links, and non-SQLite bytes with contracted codes", (t) => {
  const directory = temporaryDirectory(t, "pm-er-invalid-db-");
  const missing = join(directory, "missing.sqlite");
  const ordinary = join(directory, "ordinary.txt");
  const empty = join(directory, "empty.sqlite");
  const link = join(directory, "link.sqlite");
  writeFileSync(ordinary, "not a database");
  writeFileSync(empty, "");
  symlinkSync(ordinary, link);
  for (const path of [missing, directory, link]) {
    assert.throws(
      () => readErSnapshot({ dbFile: path }),
      (error) => error?.code === "INVALID_ARGUMENT",
      path,
    );
  }
  for (const path of [ordinary, empty]) {
    assert.throws(
      () => readErSnapshot({ dbFile: path }),
      (error) => error?.code === "INVALID_DATABASE",
      path,
    );
  }
});

test("an unavailable virtual-table module produces columns:null without failing the snapshot", (t) => {
  const directory = temporaryDirectory(t, "pm-er-virtual-missing-");
  const file = join(directory, "virtual.sqlite");
  const db = new DatabaseSync(file);
  try {
    if (typeof db.enableDefensive === "function") db.enableDefensive(false);
    db.exec("CREATE TABLE seed(value TEXT); PRAGMA writable_schema = ON");
    db.prepare(
      `INSERT INTO sqlite_schema(type, name, tbl_name, rootpage, sql)
       VALUES('table', 'ghost_virtual', 'ghost_virtual', 0,
              'CREATE VIRTUAL TABLE ghost_virtual USING unavailable_module(value)')`,
    ).run();
    db.exec("PRAGMA writable_schema = OFF; PRAGMA schema_version = 2");
  } finally {
    db.close();
  }
  const snapshot = readErSnapshot({ dbFile: file });
  assert.deepEqual(findTable(snapshot, "ghost_virtual"), {
    name: "ghost_virtual",
    kind: "virtual",
    columns: null,
    uniques: [],
  });
  assert.throws(
    () =>
      readErSnapshot({
        dbFile: file,
        relations: {
          version: 1,
          relations: [
            {
              from: "ghost_virtual",
              columns: ["value"],
              to: "seed",
              toColumns: ["value"],
            },
          ],
        },
      }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
});

test("the snapshot is one coherent WAL read transaction when a writer commits between catalog queries", (t) => {
  const fixture = database(t, "CREATE TABLE old_table(value TEXT);", "pm-er-wal-");
  const setup = new DatabaseSync(fixture.file);
  setup.exec("PRAGMA journal_mode = WAL");
  setup.close();
  const writer = new DatabaseSync(fixture.file);
  const originalPrepare = DatabaseSync.prototype.prepare;
  let injected = false;
  DatabaseSync.prototype.prepare = function prepareWithCommit(sql, ...args) {
    if (!injected && /pragma_table_xinfo/iu.test(String(sql))) {
      injected = true;
      writer.exec("CREATE TABLE new_table(value TEXT)");
    }
    return Reflect.apply(originalPrepare, this, [sql, ...args]);
  };
  let snapshot;
  try {
    snapshot = readErSnapshot({ dbFile: fixture.file });
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
    writer.close();
  }
  assert.equal(injected, true);
  assert.deepEqual(snapshot.tables.map(({ name }) => name), ["old_table"]);
  const after = readErSnapshot({ dbFile: fixture.file });
  assert.deepEqual(after.tables.map(({ name }) => name), ["new_table", "old_table"]);
});

test("renderer is deterministic, non-mutating, escaped, isolated, hash-CSP protected, and includes distinct diagram/text relation semantics", () => {
  const snapshot = manualSnapshot();
  const before = structuredClone(snapshot);
  const first = render(snapshot);
  const second = render(structuredClone(snapshot));
  assert.equal(first, second);
  assert.deepEqual(snapshot, before);
  assert.ok(first.indexOf(ER_MARKER) >= 0 && first.indexOf(ER_MARKER) < 512);
  assert.match(first, /<html lang="zh-CN">/u);
  assert.equal((first.match(/<style>/gu) ?? []).length, 1);
  assert.equal((first.match(/<script>/gu) ?? []).length, 1);
  assert.equal(first.includes("<img onerror=x>"), false);
  assert.equal(first.includes("database</script>"), false);
  assert.equal(first.includes("\u0000"), false);
  assert.ok(first.includes("\ufffd"));
  assert.match(first, /<bdi>[^<]*\u202E[^<]*<\/bdi>|<tspan class="isolate">[^<]*\u202E[^<]*<\/tspan>/u);
  assert.equal(/<[A-Za-z][^>]*\sstyle\s*=/u.test(first), false);
  assert.equal(/<[A-Za-z][^>]*\son[a-z-]+\s*=/iu.test(first), false);
  assert.equal(first.includes("unsafe-inline"), false);
  assert.match(first, /default-src 'none'/u);

  const style = first.match(/<style>([\s\S]*?)<\/style>/u)?.[1];
  const script = first.match(/<script>([\s\S]*?)<\/script>/u)?.[1];
  assert.ok(style);
  assert.ok(script);
  const styleHash = createHash("sha256").update(style, "utf8").digest("base64");
  const scriptHash = createHash("sha256").update(script, "utf8").digest("base64");
  assert.ok(first.includes(`style-src 'sha256-${styleHash}'`));
  assert.ok(first.includes(`script-src 'sha256-${scriptHash}'`));
  assert.doesNotMatch(
    script,
    /\binnerHTML\b|\beval\s*\(|\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\blocalStorage\b|\bsessionStorage\b/iu,
  );

  assert.match(first, /实线：物理外键/u);
  assert.match(first, /虚线：供应的逻辑关系/u);
  assert.match(first, /N:1/u);
  assert.match(first, /1:1/u);
  assert.match(first, /○ 可空/u);
  assert.match(first, /目标不存在或不匹配/u);
  assert.match(first, /列未知/u);
  assert.match(first, /无关系表/u);
  assert.match(first, /引用 →/u);
  assert.match(first, /被引用 ←/u);
  assert.match(first, /逻辑 →/u);
  assert.match(first, /生成列/u);
  assert.match(first, /@media \(max-width: 560px\)/u);
  assert.match(first, /@media print/u);
  assert.match(script, /beforeprint/u);
  assert.match(script, /afterprint/u);
  assert.match(script, /event\.key === "Enter"/u);

  const paths = [...first.matchAll(/<path class="er-edge-path" d="([^"]+)"/gu)].map((match) => match[1]);
  assert.equal(paths.length, snapshot.foreignKeys.length + snapshot.logicalRelations.length);
  assert.equal(new Set(paths).size, paths.length, "parallel, cyclic, and self edges must remain distinguishable");

  const nodes = [...first.matchAll(/<g class="er-node"[^>]*><rect x="([-\d.]+)" y="([-\d.]+)" width="([-\d.]+)" height="([-\d.]+)"/gu)]
    .map((match) => ({ x: Number(match[1]), y: Number(match[2]), width: Number(match[3]), height: Number(match[4]) }));
  assert.equal(nodes.length, snapshot.tables.length);
  for (let left = 0; left < nodes.length; left += 1) {
    for (let right = left + 1; right < nodes.length; right += 1) {
      const a = nodes[left];
      const b = nodes[right];
      const overlaps =
        a.x < b.x + b.width &&
        a.x + a.width > b.x &&
        a.y < b.y + b.height &&
        a.y + a.height > b.y;
      assert.equal(overlaps, false, `diagram boxes ${left} and ${right} overlap`);
    }
  }
});

test("table detail cards stay shrinkable when open and expose an aria-hidden closed/open marker", () => {
  const snapshot = manualSnapshot();
  const html = render(snapshot);
  const style = html.match(/<style>([\s\S]*?)<\/style>/u)?.[1] ?? "";

  assert.match(
    style,
    /\.table-list\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/u,
  );
  assert.match(style, /\.table-list\s*>\s*li\s*\{[^}]*min-width:\s*0;/u);
  assert.match(style, /\.table-item\s*\{[^}]*min-width:\s*0;/u);
  assert.match(
    style,
    /\.column-wrap\s*\{[^}]*max-width:\s*100%;[^}]*overflow-x:\s*auto;/u,
  );
  assert.match(
    style,
    /\.detail-marker::before\s*\{[^}]*content:\s*"▸";[^}]*\}/u,
  );
  assert.match(
    style,
    /\.table-item\[open\]\s*>\s*summary\s+\.detail-marker::before\s*\{[^}]*content:\s*"▾";[^}]*\}/u,
  );
  assert.equal(
    (html.match(/<span class="detail-marker" aria-hidden="true"><\/span>/gu) ?? []).length,
    snapshot.tables.length,
  );
});

test("renderer handles empty and unknown schemas and rejects malformed closed shapes, inconsistent relation fields, and size overflow", () => {
  const empty = {
    contract: "pm.er-snapshot",
    version: 1,
    name: "empty.sqlite",
    excluded: 0,
    views: [],
    tables: [],
    foreignKeys: [],
    logicalRelations: [],
  };
  const emptyHtml = render(empty);
  assert.match(emptyHtml, /没有表可显示/u);
  assert.match(emptyHtml, /数据库中没有可显示的表/u);
  assert.match(emptyHtml, /没有视图/u);
  assert.match(emptyHtml, /显示 0 \/ 0 张表/u);

  const invalidSnapshots = [
    null,
    {},
    { ...empty, contract: "wrong" },
    { ...empty, version: 2 },
    { ...empty, extra: true },
    { ...empty, tables: null },
    {
      ...manualSnapshot(),
      foreignKeys: [{ ...manualSnapshot().foreignKeys[0], resolved: false }],
    },
    {
      ...manualSnapshot(),
      foreignKeys: [{ ...manualSnapshot().foreignKeys[0], nullable: false }],
    },
    {
      ...manualSnapshot(),
      foreignKeys: [{ ...manualSnapshot().foreignKeys[0], childUnique: false }],
    },
  ];
  for (const value of invalidSnapshots) {
    assert.throws(
      () => renderErHtml(value, { generatedAt: GENERATED_AT }),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
  }
  for (const options of [null, {}, { generatedAt: "now" }, { generatedAt: GENERATED_AT, extra: true }]) {
    assert.throws(
      () => renderErHtml(empty, options),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
  }
  const tooManyTables = {
    ...empty,
    tables: Array.from({ length: 501 }, (_, index) => ({
      name: `table_${index}`,
      kind: "table",
      columns: [],
      uniques: [],
    })),
  };
  assert.throws(() => render(tooManyTables), (error) => error?.code === "INVALID_ARGUMENT");
  const tooManyColumns = {
    ...empty,
    tables: [
      {
        name: "large",
        kind: "table",
        columns: Array.from({ length: 10001 }, (_, index) => ({
          name: `column_${index}`,
          type: "TEXT",
          nullable: true,
          primaryKey: null,
          generated: false,
        })),
        uniques: [],
      },
    ],
  };
  assert.throws(() => render(tooManyColumns), (error) => error?.code === "INVALID_ARGUMENT");
});

test("CLI help lists all three commands and er export writes exact metadata, mode 0600, logical relations, exclusions, and unchanged database bytes", (t) => {
  const fixture = database(
    t,
    `
      CREATE TABLE secret_table(id INTEGER PRIMARY KEY);
      CREATE TABLE parent(id INTEGER PRIMARY KEY);
      CREATE TABLE child(parent_id INTEGER REFERENCES parent(id), secret_id INTEGER REFERENCES secret_table(id));
    `,
    "pm-er-cli-success-",
  );
  const relations = join(fixture.directory, "relations.json");
  writeFileSync(
    relations,
    JSON.stringify({
      version: 1,
      relations: [
        { from: "child", columns: ["parent_id"], to: "parent", toColumns: ["id"], label: "logical" },
        { from: "child", columns: ["secret_id"], to: "secret_table", toColumns: ["id"], label: "excluded" },
      ],
    }),
  );
  const caller = temporaryDirectory(t, "pm-er-cli-caller-");
  const beforeHash = fileHash(fixture.file);

  for (const args of [["--help"], ["help"], ["er", "--help"], ["repo", "--help"], ["export", "--help"]]) {
    const result = runCli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const help = parseLine(result.stdout);
    assert.match(help.usage, /html-cli\.js export/u);
    assert.match(help.usage, /html-cli\.js repo/u);
    assert.match(help.usage, /html-cli\.js er/u);
    assert.ok(help.command.er);
  }

  const result = runCli(
    [
      "er",
      "--db",
      fixture.file,
      "--relations",
      relations,
      "--exclude",
      "SECRET_TABLE",
      "--out",
      "er.html",
    ],
    { cwd: caller },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const payload = parseLine(result.stdout);
  exactKeys(payload, [
    "out",
    "tables",
    "foreignKeys",
    "logicalRelations",
    "excluded",
    "bytes",
    "gitIgnored",
  ]);
  assert.equal(payload.out, join(caller, "er.html"));
  assert.equal(payload.tables, 2);
  assert.equal(payload.foreignKeys, 1);
  assert.equal(payload.logicalRelations, 1);
  assert.equal(payload.excluded, 1);
  assert.equal(payload.gitIgnored, null);
  const html = readFileSync(payload.out, "utf8");
  assert.equal(payload.bytes, Buffer.byteLength(html));
  assert.ok(html.slice(0, 512).includes(ER_MARKER));
  assertPosixMode(lstatSync(payload.out).mode, 0o600);
  assert.equal(html.includes("secret_table"), false);
  assert.match(html, /logical/u);
  assert.equal(fileHash(fixture.file), beforeHash);
  assert.deepEqual(
    readdirSync(caller).filter((name) => name.includes(".tmp-")),
    [],
  );
});

test("CLI enforces command-specific markers, path separation, relation file limits, and preserves existing files", (t) => {
  const fixture = database(t, "CREATE TABLE item(id INTEGER PRIMARY KEY);", "pm-er-cli-safety-");
  const outputRoot = temporaryDirectory(t, "pm-er-cli-safety-out-");
  const relations = join(outputRoot, "relations.json");
  writeFileSync(relations, JSON.stringify({ version: 1, relations: [] }));

  const ordinary = join(outputRoot, "ordinary.html");
  writeFileSync(ordinary, "ordinary bytes");
  assertFailure(runCli(["er", "--db", fixture.file, "--out", ordinary]), "OUTPUT_EXISTS");
  assert.equal(readFileSync(ordinary, "utf8"), "ordinary bytes");

  for (const [name, marker] of [
    ["plan.html", "<!-- pm-skill:plan-html v1 -->"],
    ["repo.html", "<!-- pm-skill:repo-html v1 -->"],
  ]) {
    const path = join(outputRoot, name);
    writeFileSync(path, `${marker}\nkeep`);
    assertFailure(runCli(["er", "--db", fixture.file, "--out", path]), "OUTPUT_EXISTS");
    assert.match(readFileSync(path, "utf8"), /keep/u);
  }

  const generated = join(outputRoot, "generated.html");
  writeFileSync(generated, `${ER_MARKER}\nold`);
  chmodSync(generated, 0o644);
  const replaced = runCli(["er", "--db", fixture.file, "--out", generated]);
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.equal(readFileSync(generated, "utf8").includes("\nold"), false);
  assertPosixMode(lstatSync(generated).mode, 0o600);

  for (const out of [
    fixture.file,
    `${fixture.file}-wal`,
    `${fixture.file}-shm`,
    `${fixture.file}-journal`,
    relations,
  ]) {
    assertFailure(
      runCli(["er", "--db", fixture.file, "--relations", relations, "--out", out]),
      "INVALID_ARGUMENT",
    );
  }

  const largeRelations = join(outputRoot, "large-relations.json");
  writeFileSync(largeRelations, Buffer.alloc(1024 * 1024 + 1, 0x20));
  assertFailure(
    runCli(["er", "--db", fixture.file, "--relations", largeRelations, "--out", join(outputRoot, "large.html")]),
    "INVALID_ARGUMENT",
  );

  const hardOriginal = join(outputRoot, "hard-original.html");
  const hardTarget = join(outputRoot, "hard-target.html");
  writeFileSync(hardOriginal, `${ER_MARKER}\nhard`);
  linkSync(hardOriginal, hardTarget);
  assertFailure(runCli(["er", "--db", fixture.file, "--out", hardTarget]), "INVALID_ARGUMENT");
  assert.match(readFileSync(hardOriginal, "utf8"), /hard/u);
});

test("CLI maps malformed syntax, bad relation inputs, symlink databases, invalid databases, and unknown exclusions without output", (t) => {
  const fixture = database(t, "CREATE TABLE item(id INTEGER PRIMARY KEY);", "pm-er-cli-errors-");
  const outputRoot = temporaryDirectory(t, "pm-er-cli-errors-out-");
  const output = join(outputRoot, "er.html");
  const invalidArgs = [
    [],
    ["unknown"],
    ["er"],
    ["er", "--db", fixture.file],
    ["er", "--out", output],
    ["er", "--db", fixture.file, "--out", output, "--db", fixture.file],
    ["er", "--db", fixture.file, "--out", output, "--unknown", "x"],
    ["er", "--db", fixture.file, "--out", output, "extra"],
  ];
  for (const args of invalidArgs) assertFailure(runCli(args), "INVALID_ARGUMENT");

  const malformed = join(outputRoot, "malformed.json");
  writeFileSync(malformed, "{");
  assertFailure(
    runCli(["er", "--db", fixture.file, "--relations", malformed, "--out", output]),
    "INVALID_ARGUMENT",
  );
  const relationLink = join(outputRoot, "relations-link.json");
  symlinkSync(malformed, relationLink);
  assertFailure(
    runCli(["er", "--db", fixture.file, "--relations", relationLink, "--out", output]),
    "INVALID_ARGUMENT",
  );

  const dbLink = join(outputRoot, "db-link.sqlite");
  symlinkSync(fixture.file, dbLink);
  assertFailure(runCli(["er", "--db", dbLink, "--out", output]), "INVALID_ARGUMENT");
  const badDb = join(outputRoot, "bad.sqlite");
  writeFileSync(badDb, "not sqlite");
  assertFailure(runCli(["er", "--db", badDb, "--out", output]), "INVALID_DATABASE");
  assertFailure(
    runCli(["er", "--db", fixture.file, "--exclude", "missing", "--out", output]),
    "NOT_FOUND",
  );
  assertFailure(
    runCli(["er", "--db", fixture.file, "--out", join(outputRoot, "missing", "er.html")]),
    "INVALID_ARGUMENT",
  );
  assert.equal(existsSync(output), false);
});

test("CLI waits about five seconds for an exclusive lock and returns BUSY without creating output", { timeout: 30000 }, async (t) => {
  const fixture = database(t, "CREATE TABLE item(id INTEGER PRIMARY KEY);", "pm-er-cli-busy-");
  const marker = join(fixture.directory, "locked");
  const output = join(fixture.directory, "er.html");
  const lockerScript = `
    import { DatabaseSync } from "node:sqlite";
    import { writeFileSync } from "node:fs";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("BEGIN EXCLUSIVE");
    writeFileSync(process.argv[2], "locked");
    // 持锁时间须明显长于 CLI 启动 + 5 秒等待（Windows 上 node 启动较慢）；测试结束时会被终止
    setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, 20000);
  `;
  const locker = spawn(
    process.execPath,
    ["--input-type=module", "--eval", lockerScript, fixture.file, marker],
    { stdio: ["ignore", "ignore", "ignore"] },
  );
  t.after(() => {
    if (locker.exitCode === null) locker.kill("SIGKILL");
  });
  const deadline = Date.now() + 3000;
  while (!existsSync(marker) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(existsSync(marker), true, "locker did not acquire its exclusive lock");
  const started = Date.now();
  const result = runCli(["er", "--db", fixture.file, "--out", output], { timeout: 10000 });
  const elapsed = Date.now() - started;
  assertFailure(result, "BUSY");
  assert.ok(elapsed >= 4500, `busy timeout returned too early: ${elapsed}ms`);
  // 上限含子进程启动时间；Windows 上 node 启动明显更慢
  const upper = process.platform === "win32" ? 10000 : 7500;
  assert.ok(elapsed < upper, `busy timeout returned too late: ${elapsed}ms`);
  assert.equal(existsSync(output), false);
  if (locker.exitCode === null) {
    const exited = new Promise((resolve) => locker.once("exit", resolve));
    locker.kill();
    await exited;
  }
});

test("the 500-table boundary is accepted after exclusions while 501 included tables return TOO_LARGE", (t) => {
  const directory = temporaryDirectory(t, "pm-er-limit-");
  const file = join(directory, "large.sqlite");
  const db = new DatabaseSync(file);
  try {
    const statements = [];
    for (let index = 0; index < 501; index += 1) {
      statements.push(`CREATE TABLE t_${String(index).padStart(3, "0")}(value TEXT);`);
    }
    db.exec(statements.join("\n"));
  } finally {
    db.close();
  }
  assert.throws(
    () => readErSnapshot({ dbFile: file }),
    (error) => error?.code === "TOO_LARGE",
  );
  const boundary = readErSnapshot({ dbFile: file, exclude: ["T_500"] });
  assert.equal(boundary.tables.length, 500);
  assert.equal(boundary.excluded, 1);

  const columnFile = join(directory, "columns.sqlite");
  const columnDb = new DatabaseSync(columnFile);
  try {
    const statements = [];
    const columns = Array.from({ length: 100 }, (_, index) => `c_${index} TEXT`).join(",");
    for (let index = 0; index < 101; index += 1) {
      statements.push(`CREATE TABLE columns_${String(index).padStart(3, "0")}(${columns});`);
    }
    columnDb.exec(statements.join("\n"));
  } finally {
    columnDb.close();
  }
  assert.throws(
    () => readErSnapshot({ dbFile: columnFile }),
    (error) => error?.code === "TOO_LARGE",
  );
  const columnBoundary = readErSnapshot({
    dbFile: columnFile,
    exclude: ["columns_100"],
  });
  assert.equal(
    columnBoundary.tables.reduce(
      (sum, table) => sum + (table.columns?.length ?? 0),
      0,
    ),
    10000,
  );
});
