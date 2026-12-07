import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

const ER_SNAPSHOT_URL = new URL("../src/er-snapshot.js", import.meta.url);
const ER_VIEW_URL = new URL("../src/er-view.js", import.meta.url);
const PLAN_VIEW_URL = new URL("../src/html-view.js", import.meta.url);
const REPO_VIEW_URL = new URL("../src/repo-view.js", import.meta.url);
const GENERATED_AT = "2026-08-09T10:11:12.000Z";
const ER_MARKER = "<!-- pm-skill:er-html v1 -->";
const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

function temporaryDirectory(t, prefix = "pm-er-view-acceptance-") {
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

function rows(statement, ...parameters) {
  return statement.all(...parameters).map((row) => ({ ...row }));
}

function exactKeys(value, expected) {
  assert.deepEqual(Object.keys(value).sort(), [...expected].sort());
}

function byteSorted(values) {
  return [...values].sort((left, right) =>
    Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")));
}

function tableBy(snapshot, name) {
  const table = snapshot.tables.find((candidate) => candidate.name === name);
  assert.ok(table, `missing table ${JSON.stringify(name)}`);
  return table;
}

function columnBy(table, name) {
  assert.ok(Array.isArray(table.columns), `${table.name} has unknown columns`);
  const column = table.columns.find((candidate) => candidate.name === name);
  assert.ok(column, `missing column ${JSON.stringify(name)} in ${JSON.stringify(table.name)}`);
  return column;
}

function foreignKeyBy(snapshot, from, columns) {
  const key = snapshot.foreignKeys.find((candidate) =>
    candidate.from === from && candidate.columns.length === columns.length &&
    candidate.columns.every((column, index) => column === columns[index]));
  assert.ok(key, `missing foreign key ${from}(${columns.join(",")})`);
  return key;
}

async function expectCode(operation, code) {
  try {
    await operation();
  } catch (error) {
    assert.equal(error?.code, code, error?.stack ?? String(error));
    return error;
  }
  assert.fail(`expected ${code}`);
}

async function readSnapshot(argumentsValue) {
  const { readErSnapshot } = await import(ER_SNAPSHOT_URL);
  return readErSnapshot(argumentsValue);
}

async function render(snapshot, generatedAt = GENERATED_AT) {
  const { renderErHtml } = await import(ER_VIEW_URL);
  return renderErHtml(snapshot, { generatedAt });
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function sha256Source(value) {
  return `sha256-${createHash("sha256").update(value, "utf8").digest("base64")}`;
}

function decodeHtml(value) {
  return value.replace(
    /&(amp|lt|gt|quot|#39|#x[0-9a-f]+|#[0-9]+);/giu,
    (match, entity) => {
      const normalized = entity.toLowerCase();
      if (normalized === "amp") return "&";
      if (normalized === "lt") return "<";
      if (normalized === "gt") return ">";
      if (normalized === "quot") return '"';
      if (normalized === "#39") return "'";
      if (normalized.startsWith("#x")) {
        return String.fromCodePoint(Number.parseInt(normalized.slice(2), 16));
      }
      if (normalized.startsWith("#")) {
        return String.fromCodePoint(Number.parseInt(normalized.slice(1), 10));
      }
      return match;
    },
  );
}

function parseAttributes(source) {
  const attributes = Object.create(null);
  const body = source.replace(/^<\/?\s*[^\s/>]+/u, "").replace(/\/?\s*>$/u, "");
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  for (const match of body.matchAll(pattern)) {
    const [, name, doubleQuoted, singleQuoted, bare] = match;
    attributes[name.toLowerCase()] = decodeHtml(doubleQuoted ?? singleQuoted ?? bare ?? "");
  }
  return attributes;
}

function parseDocument(html) {
  const scrubbed = html
    .replace(/(<script\b[^>]*>)[\s\S]*?(<\/script>)/giu, "$1$2")
    .replace(/(<style\b[^>]*>)[\s\S]*?(<\/style>)/giu, "$1$2");
  const root = { tag: "#document", attrs: {}, children: [], parent: null };
  const stack = [root];
  const tokens = scrubbed.match(/<!--[\s\S]*?-->|<![^>]*>|<\/?[A-Za-z][^>]*>|[^<]+/gu) ?? [];
  for (const token of tokens) {
    if (token.startsWith("<!--") || /^<!/u.test(token)) continue;
    if (token.startsWith("</")) {
      const tag = token.match(/^<\/\s*([^\s>]+)/u)?.[1]?.toLowerCase();
      while (stack.length > 1) {
        const current = stack.pop();
        if (current.tag === tag) break;
      }
      continue;
    }
    if (token.startsWith("<")) {
      const tag = token.match(/^<\s*([^\s/>]+)/u)?.[1]?.toLowerCase();
      if (!tag) continue;
      const parent = stack.at(-1);
      const node = { tag, attrs: parseAttributes(token), children: [], parent };
      parent.children.push(node);
      if (!VOID_ELEMENTS.has(tag) && !token.endsWith("/>")) stack.push(node);
      continue;
    }
    if (token !== "") {
      stack.at(-1).children.push({ tag: "#text", text: token, parent: stack.at(-1) });
    }
  }
  return root;
}

function descendants(root, predicate) {
  const found = [];
  const visit = (node) => {
    if (predicate(node)) found.push(node);
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return found;
}

function nodeText(node) {
  if (node.tag === "#text") return decodeHtml(node.text);
  return (node.children ?? []).map(nodeText).join("");
}

function normalizedText(node) {
  return nodeText(node).replace(/\s+/gu, " ").trim();
}

function accessibleName(node) {
  return [node.attrs?.["aria-label"], node.attrs?.title, normalizedText(node)]
    .filter((value) => typeof value === "string" && value.trim() !== "")
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
}

function detailForTable(document, tableName) {
  const matches = descendants(document, (node) => {
    if (node.tag !== "details") return false;
    const summary = (node.children ?? []).find((child) => child.tag === "summary");
    return summary !== undefined && normalizedText(summary).includes(tableName);
  });
  assert.equal(matches.length, 1, `expected one details element for ${JSON.stringify(tableName)}`);
  return matches[0];
}

function visibleText(html) {
  return normalizedText(parseDocument(html));
}

function textWithoutTags(document, excludedTags) {
  const visit = (node) => {
    if (excludedTags.has(node.tag)) return "";
    if (node.tag === "#text") return decodeHtml(node.text);
    return (node.children ?? []).map(visit).join("");
  };
  return visit(document).replace(/\s+/gu, " ").trim();
}

function inlineContents(html, tag) {
  return [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "giu"))]
    .map((match) => match[1]);
}

function inlineContent(html, tag) {
  const matches = inlineContents(html, tag);
  assert.equal(matches.length, 1, `expected one inline ${tag}`);
  return matches[0];
}

function column(name, overrides = {}) {
  return {
    name,
    type: overrides.type ?? "INTEGER",
    nullable: overrides.nullable ?? true,
    primaryKey: overrides.primaryKey ?? null,
    generated: overrides.generated ?? false,
  };
}

function table(name, columns, overrides = {}) {
  return {
    name,
    kind: overrides.kind ?? "table",
    columns,
    uniques: overrides.uniques ?? [],
  };
}

function physical(from, columnsValue, to, toColumns, overrides = {}) {
  return {
    from,
    columns: columnsValue,
    to,
    toColumns,
    resolved: overrides.resolved ?? true,
    nullable: overrides.nullable ?? true,
    childUnique: overrides.childUnique ?? false,
    onUpdate: overrides.onUpdate ?? "NO ACTION",
    onDelete: overrides.onDelete ?? "NO ACTION",
  };
}

function logical(from, columnsValue, to, toColumns, label = "") {
  return { from, columns: columnsValue, to, toColumns, label };
}

function erSnapshot(overrides = {}) {
  return {
    contract: "pm.er-snapshot",
    version: 1,
    name: overrides.name ?? "synthetic.sqlite",
    excluded: overrides.excluded ?? 0,
    views: overrides.views ?? [],
    tables: overrides.tables ?? [],
    foreignKeys: overrides.foreignKeys ?? [],
    logicalRelations: overrides.logicalRelations ?? [],
  };
}

function numericRectangle(node) {
  if (node.tag !== "rect") return null;
  const rectangle = {
    x: Number(node.attrs.x ?? 0),
    y: Number(node.attrs.y ?? 0),
    width: Number(node.attrs.width),
    height: Number(node.attrs.height),
  };
  if (!Object.values(rectangle).every(Number.isFinite)) return null;
  if (!(rectangle.width > 0 && rectangle.height > 0)) return null;
  return rectangle;
}

function rectanglesOverlap(left, right) {
  return left.x < right.x + right.width && right.x < left.x + left.width &&
    left.y < right.y + right.height && right.y < left.y + left.height;
}

function nearestRectangle(node, boundary) {
  let current = node.parent;
  while (current && current !== boundary.parent) {
    const rectangles = descendants(current, (candidate) => numericRectangle(candidate) !== null)
      .map(numericRectangle);
    if (rectangles.length === 1) return rectangles[0];
    if (current === boundary) break;
    current = current.parent;
  }
  return null;
}

function svgTableRectangle(svg, tableName) {
  const labels = descendants(svg, (node) =>
    ["text", "tspan", "span", "div"].includes(node.tag) && normalizedText(node) === tableName);
  const rectangles = labels
    .map((label) => nearestRectangle(label, svg))
    .filter((rectangle) => rectangle !== null);
  assert.ok(rectangles.length > 0, `SVG table ${JSON.stringify(tableName)} has no measurable box`);
  return rectangles[0];
}

function svgViewport(svg) {
  const viewBox = (svg.attrs.viewbox ?? "").trim().split(/[\s,]+/u).map(Number);
  if (viewBox.length === 4 && viewBox.every(Number.isFinite) && viewBox[2] > 0 && viewBox[3] > 0) {
    return { x: viewBox[0], y: viewBox[1], width: viewBox[2], height: viewBox[3] };
  }
  const viewport = {
    x: Number(svg.attrs.x ?? 0),
    y: Number(svg.attrs.y ?? 0),
    width: Number(svg.attrs.width),
    height: Number(svg.attrs.height),
  };
  assert.ok(
    Object.values(viewport).every(Number.isFinite) && viewport.width > 0 && viewport.height > 0,
    "SVG has no numeric viewBox or viewport",
  );
  return viewport;
}

function nonOverlappingSubset(rectangles, required, start = 0, selected = []) {
  if (selected.length >= required) return selected;
  if (rectangles.length - start < required - selected.length) return null;
  for (let index = start; index < rectangles.length; index += 1) {
    const candidate = rectangles[index];
    if (selected.every((existing) => !rectanglesOverlap(existing, candidate))) {
      const result = nonOverlappingSubset(rectangles, required, index + 1, [...selected, candidate]);
      if (result) return result;
    }
  }
  return null;
}

function assertNonOverlappingSvgBoxes(document, tableNames) {
  const svg = descendants(document, (node) => node.tag === "svg")[0];
  assert.ok(svg, "ER page has no inline SVG");
  const mapped = [];
  for (const name of tableNames) {
    const label = descendants(svg, (node) =>
      ["text", "span", "div"].includes(node.tag) && normalizedText(node) === name)[0];
    if (!label) continue;
    const rectangle = nearestRectangle(label, svg);
    if (rectangle) mapped.push(rectangle);
  }
  if (mapped.length === tableNames.length) {
    for (let left = 0; left < mapped.length; left += 1) {
      for (let right = left + 1; right < mapped.length; right += 1) {
        assert.equal(rectanglesOverlap(mapped[left], mapped[right]), false, "labeled SVG table boxes overlap");
      }
    }
    return;
  }

  const rectangles = descendants(svg, (node) => numericRectangle(node) !== null)
    .map(numericRectangle)
    .slice(0, 80);
  if (rectangles.length > 0) {
    assert.ok(
      nonOverlappingSubset(rectangles, tableNames.length),
      "SVG exposes rectangles but no non-overlapping set large enough for every table",
    );
  }
}

test("readErSnapshot preserves composite FK order, infers omitted target PKs, marks unresolved targets, and keeps self, cyclic, and parallel foreign keys without name inference", async (t) => {
  const { dbFile } = createDatabase(t, `
    CREATE TABLE parent_comp (
      tenant TEXT NOT NULL,
      code INTEGER NOT NULL,
      payload TEXT,
      PRIMARY KEY (tenant, code)
    ) WITHOUT ROWID;
    CREATE TABLE child_comp (
      second TEXT NOT NULL,
      first INTEGER NOT NULL,
      UNIQUE (second, first),
      FOREIGN KEY (second, first) REFERENCES parent_comp (tenant, code)
        ON UPDATE CASCADE ON DELETE SET NULL
    );
    CREATE TABLE parent_omitted (
      region TEXT,
      code INTEGER,
      PRIMARY KEY (region, code)
    ) WITHOUT ROWID;
    CREATE TABLE child_omitted (
      local_region TEXT,
      local_code INTEGER NOT NULL,
      FOREIGN KEY (local_region, local_code) REFERENCES parent_omitted
    );
    CREATE TABLE child_missing (
      x TEXT NOT NULL,
      y TEXT NOT NULL,
      FOREIGN KEY (x, y) REFERENCES absent_parent (a, b)
    );
    CREATE TABLE child_missing_omitted (
      x TEXT REFERENCES absent_implicit
    );
    CREATE TABLE mismatch_parent (
      a TEXT,
      b TEXT,
      PRIMARY KEY (a, b)
    );
    CREATE TABLE child_mismatch (
      x TEXT,
      y TEXT,
      FOREIGN KEY (x, y) REFERENCES mismatch_parent (a, no_such)
    );
    CREATE TABLE self_node (
      id INTEGER PRIMARY KEY,
      parent_id INTEGER REFERENCES self_node (id)
    );
    CREATE TABLE cycle_a (
      id INTEGER PRIMARY KEY,
      b_id INTEGER REFERENCES cycle_b (id)
    );
    CREATE TABLE cycle_b (
      id INTEGER PRIMARY KEY,
      a_id INTEGER REFERENCES cycle_a (id)
    );
    CREATE TABLE parallel_parent (
      id INTEGER PRIMARY KEY,
      alternate TEXT UNIQUE
    );
    CREATE TABLE parallel_child (
      primary_parent INTEGER UNIQUE REFERENCES parallel_parent (id),
      alternate_parent TEXT REFERENCES parallel_parent (alternate)
    );
    CREATE TABLE customers (id INTEGER PRIMARY KEY);
    CREATE TABLE named_only (customer_id INTEGER);
  `, {
    verify(db) {
      assert.deepEqual(
        rows(db.prepare("PRAGMA foreign_key_list('child_comp')")).map(({ seq, from, to }) => ({ seq, from, to })),
        [
          { seq: 0, from: "second", to: "tenant" },
          { seq: 1, from: "first", to: "code" },
        ],
      );
      assert.deepEqual(
        rows(db.prepare("PRAGMA foreign_key_list('child_omitted')")).map(({ to }) => to),
        [null, null],
      );
      assert.equal(rows(db.prepare("PRAGMA foreign_key_list('parallel_child')")).length, 2);
      assert.equal(rows(db.prepare("PRAGMA foreign_key_list('named_only')")).length, 0);
    },
  });

  const snapshot = await readSnapshot({ dbFile, relations: undefined, exclude: [] });
  exactKeys(snapshot, ["contract", "version", "name", "excluded", "views", "tables", "foreignKeys", "logicalRelations"]);
  assert.equal(snapshot.contract, "pm.er-snapshot");
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.name, "fixture.sqlite");
  assert.equal(snapshot.excluded, 0);
  assert.deepEqual(snapshot.views, []);
  assert.deepEqual(snapshot.logicalRelations, []);
  assert.deepEqual(snapshot.tables.map(({ name }) => name), byteSorted(snapshot.tables.map(({ name }) => name)));
  for (const tableValue of snapshot.tables) {
    exactKeys(tableValue, ["name", "kind", "columns", "uniques"]);
    assert.equal(tableValue.kind, "table");
    for (const columnValue of tableValue.columns) {
      exactKeys(columnValue, ["name", "type", "nullable", "primaryKey", "generated"]);
    }
  }

  assert.equal(snapshot.foreignKeys.length, 10);
  for (const key of snapshot.foreignKeys) {
    exactKeys(key, ["from", "columns", "to", "toColumns", "resolved", "nullable", "childUnique", "onUpdate", "onDelete"]);
  }

  const composite = foreignKeyBy(snapshot, "child_comp", ["second", "first"]);
  assert.deepEqual(composite.toColumns, ["tenant", "code"]);
  assert.equal(composite.resolved, true);
  assert.equal(composite.nullable, false);
  assert.equal(composite.childUnique, true);
  assert.equal(composite.onUpdate, "CASCADE");
  assert.equal(composite.onDelete, "SET NULL");

  const omitted = foreignKeyBy(snapshot, "child_omitted", ["local_region", "local_code"]);
  assert.deepEqual(omitted.toColumns, ["region", "code"]);
  assert.equal(omitted.resolved, true);
  assert.equal(omitted.nullable, true);
  assert.equal(omitted.childUnique, false);

  const missing = foreignKeyBy(snapshot, "child_missing", ["x", "y"]);
  assert.deepEqual(missing.toColumns, ["a", "b"]);
  assert.equal(missing.resolved, false);
  const missingImplicit = foreignKeyBy(snapshot, "child_missing_omitted", ["x"]);
  assert.equal(missingImplicit.toColumns, null);
  assert.equal(missingImplicit.resolved, false);
  const mismatched = foreignKeyBy(snapshot, "child_mismatch", ["x", "y"]);
  assert.deepEqual(mismatched.toColumns, ["a", "no_such"]);
  assert.equal(mismatched.resolved, false);

  const self = foreignKeyBy(snapshot, "self_node", ["parent_id"]);
  assert.equal(self.to, "self_node");
  assert.equal(self.nullable, true);
  assert.equal(self.childUnique, false);
  assert.equal(foreignKeyBy(snapshot, "cycle_a", ["b_id"]).to, "cycle_b");
  assert.equal(foreignKeyBy(snapshot, "cycle_b", ["a_id"]).to, "cycle_a");
  assert.equal(foreignKeyBy(snapshot, "parallel_child", ["primary_parent"]).childUnique, true);
  assert.equal(foreignKeyBy(snapshot, "parallel_child", ["alternate_parent"]).childUnique, false);
  assert.equal(snapshot.foreignKeys.some(({ from }) => from === "named_only"), false);

  const parent = tableBy(snapshot, "parent_comp");
  assert.deepEqual(parent.columns.map(({ name, primaryKey }) => ({ name, primaryKey })), [
    { name: "tenant", primaryKey: 1 },
    { name: "code", primaryKey: 2 },
    { name: "payload", primaryKey: null },
  ]);
});

test("nullable, primary-key, generated-column, and unique metadata follow ordinary, rowid, WITHOUT ROWID, STRICT, partial-index, and expression-index rules", async (t) => {
  const { dbFile } = createDatabase(t, `
    CREATE TABLE target_text (code TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TABLE target_int (id INTEGER PRIMARY KEY);
    CREATE TABLE ordinary_pk (
      code TEXT PRIMARY KEY REFERENCES target_text (code),
      payload TEXT
    );
    CREATE TABLE rowid_pk (
      id INTEGER PRIMARY KEY REFERENCES target_int (id),
      payload TEXT
    );
    CREATE TABLE without_rowid (
      code TEXT PRIMARY KEY REFERENCES target_text (code),
      payload TEXT
    ) WITHOUT ROWID;
    CREATE TABLE strict_pk (
      code TEXT PRIMARY KEY REFERENCES target_text (code),
      payload TEXT
    ) STRICT;
    CREATE TABLE explicit_not_null (
      code TEXT NOT NULL UNIQUE REFERENCES target_text (code)
    );
    CREATE TABLE ordinary_fk (
      id INTEGER PRIMARY KEY,
      target_code TEXT REFERENCES target_text (code)
    );
    CREATE TABLE unique_mix (
      a TEXT,
      b TEXT,
      c TEXT,
      d TEXT,
      PRIMARY KEY (a, b),
      UNIQUE (b, c)
    );
    CREATE UNIQUE INDEX unique_full ON unique_mix (c, d);
    CREATE UNIQUE INDEX unique_partial ON unique_mix (a, d) WHERE d IS NOT NULL;
    CREATE UNIQUE INDEX unique_expression ON unique_mix (lower(c));
    CREATE UNIQUE INDEX unique_duplicate ON unique_mix (b, c);
    CREATE TABLE generated_types (
      raw VaRcHaR(17),
      stored "Odd Type" GENERATED ALWAYS AS (raw || '-stored') STORED,
      virtual TEXT GENERATED ALWAYS AS (raw || '-virtual') VIRTUAL
    );
  `, {
    verify(db) {
      const ordinaryInfo = rows(db.prepare("PRAGMA table_xinfo('ordinary_pk')"));
      const rowidInfo = rows(db.prepare("PRAGMA table_xinfo('rowid_pk')"));
      const strictInfo = rows(db.prepare("PRAGMA table_xinfo('strict_pk')"));
      assert.equal(ordinaryInfo[0].notnull, 0);
      assert.equal(rowidInfo[0].notnull, 0);
      assert.equal(strictInfo[0].notnull, 1);
      db.prepare("INSERT INTO ordinary_pk(code) VALUES (NULL)").run();
      assert.throws(() => db.prepare("INSERT INTO strict_pk(code) VALUES (NULL)").run());
      const indexes = rows(db.prepare("PRAGMA index_list('unique_mix')"));
      assert.ok(indexes.some(({ name, partial }) => name === "unique_partial" && partial === 1));
      assert.ok(rows(db.prepare("PRAGMA index_xinfo('unique_expression')")).some(({ cid }) => cid === -2));
      const generated = rows(db.prepare("PRAGMA table_xinfo('generated_types')"));
      assert.deepEqual(generated.map(({ hidden }) => hidden), [0, 3, 2]);
    },
  });

  const snapshot = await readSnapshot({ dbFile, relations: undefined, exclude: [] });
  const expectations = [
    ["ordinary_pk", "code", true],
    ["rowid_pk", "id", false],
    ["without_rowid", "code", false],
    ["strict_pk", "code", false],
    ["explicit_not_null", "code", false],
    ["ordinary_fk", "target_code", true],
  ];
  for (const [tableName, columnName, nullable] of expectations) {
    assert.equal(columnBy(tableBy(snapshot, tableName), columnName).nullable, nullable, `${tableName}.${columnName}`);
    assert.equal(foreignKeyBy(snapshot, tableName, [columnName]).nullable, nullable, `${tableName} FK`);
  }
  for (const tableName of ["ordinary_pk", "rowid_pk", "without_rowid", "strict_pk", "explicit_not_null"]) {
    assert.equal(foreignKeyBy(snapshot, tableName, [tableBy(snapshot, tableName).columns[0].name]).childUnique, true);
  }
  assert.equal(foreignKeyBy(snapshot, "ordinary_fk", ["target_code"]).childUnique, false);

  const uniqueMix = tableBy(snapshot, "unique_mix");
  assert.deepEqual(uniqueMix.uniques, [["b", "c"], ["c", "d"]]);
  assert.equal(uniqueMix.uniques.some((columnsValue) => columnsValue.join("\0") === "a\0b"), false);
  assert.equal(uniqueMix.uniques.some((columnsValue) => columnsValue.join("\0") === "a\0d"), false);
  assert.equal(uniqueMix.uniques.flat().includes("lower(c)"), false);

  const generated = tableBy(snapshot, "generated_types");
  assert.deepEqual(generated.columns, [
    { name: "raw", type: "VaRcHaR(17)", nullable: true, primaryKey: null, generated: false },
    { name: "stored", type: "Odd Type", nullable: true, primaryKey: null, generated: true },
    { name: "virtual", type: "TEXT", nullable: true, primaryKey: null, generated: true },
  ]);
});

test("virtual tables, shadow tables, sqlite_ internals, views, declared columns, and UTF-8 byte ordering are distinguished", async (t) => {
  const tableNames = ["zeta", "Alpha", "éclair", "中间", "sequence_owner", "search_docs"];
  const viewNames = ["view Z", "视图"];
  const missingModule = "pm_missing_virtual_module";
  let hasFts5 = true;
  const { dbFile } = createDatabase(t, `
    CREATE TABLE zeta (value TEXT);
    CREATE TABLE Alpha (value TEXT);
    CREATE TABLE ${quoteIdentifier("éclair")} (value TEXT);
    CREATE TABLE ${quoteIdentifier("中间")} (value TEXT);
    CREATE TABLE sequence_owner (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE VIEW ${quoteIdentifier("view Z")} AS SELECT value FROM zeta;
    CREATE VIEW ${quoteIdentifier("视图")} AS SELECT value FROM ${quoteIdentifier("中间")};
  `, {
    verify(db) {
      try {
        db.exec("CREATE VIRTUAL TABLE search_docs USING fts5(title, body)");
      } catch (error) {
        if (!/no such module: fts5/u.test(String(error?.message))) throw error;
        hasFts5 = false;
        db.enableDefensive?.(false);
        db.exec("PRAGMA writable_schema = ON");
        try {
          db.prepare(`
            INSERT INTO sqlite_schema (type, name, tbl_name, rootpage, sql)
            VALUES ('table', ?, ?, 0, ?)
          `).run(
            "search_docs",
            "search_docs",
            `CREATE VIRTUAL TABLE search_docs USING ${missingModule}(title, body)`,
          );
        } finally {
          db.exec("PRAGMA writable_schema = OFF");
          db.enableDefensive?.(true);
        }
      }
      assert.ok(rows(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'sqlite_sequence'")).length === 1);
    },
  });

  const fixture = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const listed = rows(fixture.prepare("PRAGMA table_list"));
    assert.ok(listed.some(({ name, type }) => name === "search_docs" && type === "virtual"));
    if (hasFts5) {
      assert.ok(listed.some(({ name, type }) => name === "search_docs_data" && type === "shadow"));
      assert.deepEqual(
        rows(fixture.prepare("PRAGMA table_xinfo('search_docs')"))
          .filter(({ hidden }) => hidden === 0)
          .map(({ name }) => name),
        ["title", "body"],
      );
    } else {
      assert.equal(listed.some(({ name }) => name.startsWith("search_docs_")), false);
      assert.throws(
        () => fixture.prepare("PRAGMA table_xinfo('search_docs')").all(),
        (error) => /no such module: pm_missing_virtual_module/u.test(String(error?.message)),
      );
    }
  } finally {
    fixture.close();
  }

  const snapshot = await readSnapshot({ dbFile, relations: undefined, exclude: [] });
  assert.deepEqual(snapshot.tables.map(({ name }) => name), byteSorted(tableNames));
  assert.deepEqual(snapshot.views, byteSorted(viewNames));
  assert.equal(snapshot.tables.some(({ name }) => name.startsWith("sqlite_")), false);
  const virtual = tableBy(snapshot, "search_docs");
  assert.equal(virtual.kind, "virtual");
  if (hasFts5) {
    assert.equal(snapshot.tables.some(({ name }) => name.startsWith("search_docs_")), false);
    assert.deepEqual(virtual.columns?.map(({ name }) => name), ["title", "body"]);
  } else {
    assert.equal(virtual.columns, null);
  }
  assert.deepEqual(virtual.uniques, []);
  for (const name of tableNames.filter((value) => value !== "search_docs")) {
    assert.equal(tableBy(snapshot, name).kind, "table");
  }
});

test("row values, DEFAULT expressions, CHECK text, trigger bodies, and view SQL are present in real SQLite but absent from the snapshot and page", async (t) => {
  const sentinels = [
    "ROW-DATA-MUST-NOT-LEAK",
    "DEFAULT-TEXT-MUST-NOT-LEAK",
    "CHECK-TEXT-MUST-NOT-LEAK",
    "TRIGGER-BODY-MUST-NOT-LEAK",
    "VIEW-SQL-MUST-NOT-LEAK",
  ];
  const { dbFile } = createDatabase(t, `
    CREATE TABLE leakage_guard (
      id INTEGER PRIMARY KEY,
      value TEXT DEFAULT 'DEFAULT-TEXT-MUST-NOT-LEAK'
        CHECK (value <> 'CHECK-TEXT-MUST-NOT-LEAK')
    );
    INSERT INTO leakage_guard(value) VALUES ('ROW-DATA-MUST-NOT-LEAK');
    CREATE TRIGGER leakage_trigger AFTER INSERT ON leakage_guard BEGIN
      SELECT 'TRIGGER-BODY-MUST-NOT-LEAK';
    END;
    CREATE VIEW leakage_view AS
      SELECT 'VIEW-SQL-MUST-NOT-LEAK' AS hidden_value FROM leakage_guard;
  `, {
    verify(db) {
      assert.equal(db.prepare("SELECT value FROM leakage_guard").get().value, sentinels[0]);
      const schemaSql = rows(db.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL"))
        .map(({ sql }) => sql).join("\n");
      for (const sentinel of sentinels.slice(1)) assert.ok(schemaSql.includes(sentinel));
    },
  });

  const snapshot = await readSnapshot({ dbFile, relations: undefined, exclude: [] });
  const serialized = JSON.stringify(snapshot);
  const html = await render(snapshot);
  for (const sentinel of sentinels) {
    assert.equal(serialized.includes(sentinel), false, `snapshot leaked ${sentinel}`);
    assert.equal(html.includes(sentinel), false, `HTML leaked ${sentinel}`);
  }
  assert.deepEqual(snapshot.views, ["leakage_view"]);
  assert.deepEqual(tableBy(snapshot, "leakage_guard").columns.map(({ name }) => name), ["id", "value"]);
});

test("logical relations are explicit, labels default to empty, excluded endpoints disappear without a name trace, and ASCII-only exclude matching does not fold Unicode", async (t) => {
  const excludedName = "SecretExcludedSentinel";
  const { dbFile } = createDatabase(t, `
    CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT UNIQUE);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER, secret_id INTEGER);
    CREATE TABLE ${quoteIdentifier(excludedName)} (id INTEGER PRIMARY KEY);
    CREATE TABLE ${quoteIdentifier("ÄTable")} (id INTEGER PRIMARY KEY);
  `, {
    verify(db) {
      assert.equal(rows(db.prepare("PRAGMA foreign_key_list('orders')")).length, 0);
      assert.deepEqual(rows(db.prepare("PRAGMA table_info('orders')")).map(({ name }) => name), ["id", "customer_id", "secret_id"]);
    },
  });
  const relations = {
    version: 1,
    relations: [
      { from: "orders", columns: ["customer_id"], to: "customers", toColumns: ["id"] },
      {
        from: "orders",
        columns: ["secret_id"],
        to: excludedName,
        toColumns: ["id"],
        label: "SECRET-LOGICAL-LABEL-MUST-DISAPPEAR",
      },
    ],
  };

  const withoutLogical = await readSnapshot({ dbFile, relations: undefined, exclude: [] });
  assert.deepEqual(withoutLogical.foreignKeys, []);
  assert.deepEqual(withoutLogical.logicalRelations, []);

  const withLogical = await readSnapshot({ dbFile, relations, exclude: [] });
  assert.deepEqual(withLogical.foreignKeys, []);
  assert.equal(withLogical.logicalRelations.length, 2);
  assert.deepEqual(
    withLogical.logicalRelations.find(({ columns: [name] }) => name === "customer_id"),
    { from: "orders", columns: ["customer_id"], to: "customers", toColumns: ["id"], label: "" },
  );
  assert.deepEqual(
    withLogical.logicalRelations.find(({ columns: [name] }) => name === "secret_id"),
    {
      from: "orders",
      columns: ["secret_id"],
      to: excludedName,
      toColumns: ["id"],
      label: "SECRET-LOGICAL-LABEL-MUST-DISAPPEAR",
    },
  );

  const excluded = await readSnapshot({ dbFile, relations, exclude: [excludedName.toUpperCase()] });
  assert.equal(excluded.excluded, 1);
  assert.equal(excluded.tables.some(({ name }) => name === excludedName), false);
  assert.deepEqual(excluded.logicalRelations, [
    { from: "orders", columns: ["customer_id"], to: "customers", toColumns: ["id"], label: "" },
  ]);
  const html = await render(excluded);
  assert.equal(html.includes(excludedName), false);
  assert.equal(html.includes("SECRET-LOGICAL-LABEL-MUST-DISAPPEAR"), false);

  await expectCode(
    () => readSnapshot({ dbFile, relations: undefined, exclude: ["Secret*"] }),
    "NOT_FOUND",
  );
  await expectCode(
    () => readSnapshot({ dbFile, relations: undefined, exclude: ["ätable"] }),
    "NOT_FOUND",
  );
});

test("snapshot reads leave DELETE and WAL database bytes unchanged, including committed WAL bytes", async (t) => {
  const deleteFixture = createDatabase(t, `
    PRAGMA journal_mode = DELETE;
    CREATE TABLE delete_mode (id INTEGER PRIMARY KEY, value TEXT);
    INSERT INTO delete_mode(value) VALUES ('delete-row');
  `);
  const deleteBefore = readFileSync(deleteFixture.dbFile);
  const deleteSnapshot = await readSnapshot({ dbFile: deleteFixture.dbFile, relations: undefined, exclude: [] });
  assert.equal(tableBy(deleteSnapshot, "delete_mode").name, "delete_mode");
  assert.deepEqual(readFileSync(deleteFixture.dbFile), deleteBefore);
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    assert.equal(existsSync(`${deleteFixture.dbFile}${suffix}`), false, `unexpected DELETE sidecar ${suffix}`);
  }

  const walDirectory = temporaryDirectory(t, "pm-er-view-wal-");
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
    const snapshot = await readSnapshot({ dbFile: walFile, relations: undefined, exclude: [] });
    assert.equal(tableBy(snapshot, "wal_mode").name, "wal_mode");
    assert.deepEqual(readFileSync(walFile), mainBefore);
    assert.deepEqual(readFileSync(`${walFile}-wal`), walBefore);
    assert.equal(keeper.prepare("SELECT value FROM wal_mode").get().value, "wal-row");
  } finally {
    keeper.close();
  }
});

test("snapshot validation rejects malformed API values and enforces the exact 500-table and 10000-column boundaries", { timeout: 120000 }, async (t) => {
  const { readErSnapshot } = await import(ER_SNAPSHOT_URL);
  const missingDirectory = temporaryDirectory(t, "pm-er-view-missing-");
  const missing = join(missingDirectory, "missing.sqlite");
  await expectCode(() => readErSnapshot({ dbFile: missing, relations: undefined, exclude: [] }), "INVALID_ARGUMENT");
  assert.equal(existsSync(missing), false);

  const basic = createDatabase(t, `
    CREATE TABLE one (id INTEGER PRIMARY KEY, value TEXT);
    CREATE TABLE two (id INTEGER PRIMARY KEY, one_id INTEGER);
  `);
  const invalidCalls = [
    null,
    {},
    { dbFile: basic.dbFile, relations: undefined, exclude: "one" },
    { dbFile: basic.dbFile, relations: { version: 2, relations: [] }, exclude: [] },
    { dbFile: basic.dbFile, relations: { version: 1, relations: [], extra: true }, exclude: [] },
    {
      dbFile: basic.dbFile,
      relations: { version: 1, relations: [{ from: "two", columns: [], to: "one", toColumns: [] }] },
      exclude: [],
    },
    {
      dbFile: basic.dbFile,
      relations: { version: 1, relations: [{ from: "two", columns: ["missing"], to: "one", toColumns: ["id"] }] },
      exclude: [],
    },
  ];
  for (const argumentsValue of invalidCalls) {
    await expectCode(() => readErSnapshot(argumentsValue), "INVALID_ARGUMENT");
  }

  const tableDirectory = temporaryDirectory(t, "pm-er-view-table-limit-");
  const tableFile = join(tableDirectory, "tables.sqlite");
  let db = new DatabaseSync(tableFile);
  try {
    db.exec(`BEGIN;${Array.from({ length: 500 }, (_, index) =>
      `CREATE TABLE t_${String(index).padStart(3, "0")} (value TEXT);`).join("")}COMMIT;`);
  } finally {
    db.close();
  }
  const atTableLimit = await readErSnapshot({ dbFile: tableFile, relations: undefined, exclude: [] });
  assert.equal(atTableLimit.tables.length, 500);
  db = new DatabaseSync(tableFile);
  db.exec("CREATE TABLE t_500 (value TEXT)");
  db.close();
  await expectCode(() => readErSnapshot({ dbFile: tableFile, relations: undefined, exclude: [] }), "TOO_LARGE");

  const columnDirectory = temporaryDirectory(t, "pm-er-view-column-limit-");
  const columnFile = join(columnDirectory, "columns.sqlite");
  db = new DatabaseSync(columnFile);
  try {
    const statements = Array.from({ length: 100 }, (_, tableIndex) => {
      const columns = Array.from({ length: 100 }, (_, columnIndex) =>
        `c_${String(columnIndex).padStart(3, "0")} TEXT`).join(",");
      return `CREATE TABLE c_${String(tableIndex).padStart(3, "0")} (${columns});`;
    }).join("");
    db.exec(`BEGIN;${statements}COMMIT;`);
  } finally {
    db.close();
  }
  const atColumnLimit = await readErSnapshot({ dbFile: columnFile, relations: undefined, exclude: [] });
  assert.equal(
    atColumnLimit.tables.reduce((sum, tableValue) => sum + (tableValue.columns?.length ?? 0), 0),
    10000,
  );
  db = new DatabaseSync(columnFile);
  db.exec("CREATE TABLE c_extra (only_column TEXT)");
  db.close();
  await expectCode(() => readErSnapshot({ dbFile: columnFile, relations: undefined, exclude: [] }), "TOO_LARGE");
});

test("ER page renders physical, logical, optional, 1:1, unresolved, self, cyclic, parallel, isolated, and unknown-column information as readable text plus inline SVG", async () => {
  const tables = [
    table("self_node", [column("id", { nullable: false, primaryKey: 1 }), column("parent_id")]),
    table("cycle_a", [column("id", { nullable: false, primaryKey: 1 }), column("b_id")]),
    table("cycle_b", [column("id", { nullable: false, primaryKey: 1 }), column("a_id")]),
    table("parallel_parent", [column("id", { nullable: false, primaryKey: 1 }), column("alternate", { type: "TEXT" })], { uniques: [["alternate"]] }),
    table("parallel_child", [column("primary_parent", { nullable: false }), column("alternate_parent", { type: "TEXT" })], { uniques: [["primary_parent"]] }),
    table("broken_ref", [column("target_id")]),
    table("isolated_table", [column("id", { nullable: false, primaryKey: 1 })]),
    table("virtual_unknown", null, { kind: "virtual" }),
  ];
  const snapshot = erSnapshot({
    name: "relations.sqlite",
    tables,
    foreignKeys: [
      physical("self_node", ["parent_id"], "self_node", ["id"]),
      physical("cycle_a", ["b_id"], "cycle_b", ["id"]),
      physical("cycle_b", ["a_id"], "cycle_a", ["id"]),
      physical("parallel_child", ["primary_parent"], "parallel_parent", ["id"], { nullable: false, childUnique: true }),
      physical("parallel_child", ["alternate_parent"], "parallel_parent", ["alternate"]),
      physical("broken_ref", ["target_id"], "missing_target", null, { resolved: false }),
    ],
    logicalRelations: [
      logical("isolated_table", ["id"], "parallel_parent", ["id"], "manually supplied relation"),
    ],
  });
  const html = await render(snapshot);
  assert.ok(html.indexOf(ER_MARKER) >= 0 && html.indexOf(ER_MARKER) < 512);
  const document = parseDocument(html);
  const text = normalizedText(document);
  assert.match(text, /(?:8\s*张\s*表|表\s*8\s*张)/u);
  assert.match(text, /(?:6\s*个\s*(?:物理\s*)?外键|(?:物理\s*)?外键\s*6\s*个)/u);
  assert.match(text, /(?:1\s*个\s*逻辑关系|逻辑关系\s*1\s*个)/u);
  assert.match(text, /物理外键/u);
  assert.match(text, /逻辑关系/u);
  assert.match(text, /1:1/u);
  assert.match(text, /N:1/u);
  assert.match(text, /目标不存在或不匹配/u);
  assert.match(text, /列未知/u);
  assert.match(text, /manually supplied relation/u);
  for (const name of tables.map(({ name }) => name)) assert.ok(text.includes(name), `page omitted ${name}`);

  const svg = descendants(document, (node) => node.tag === "svg")[0];
  assert.ok(svg, "missing inline SVG");
  const svgText = normalizedText(svg);
  for (const name of ["self_node", "cycle_a", "cycle_b", "parallel_parent", "parallel_child", "isolated_table"]) {
    assert.ok(svgText.includes(name), `SVG omitted ${name}`);
  }
  for (const name of ["parent_id", "b_id", "a_id", "primary_parent", "alternate_parent", "target_id"]) {
    assert.ok(svgText.includes(name), `SVG omitted relationship column ${name}`);
  }
  assert.match(html, /stroke-dasharray/iu);
  assertNonOverlappingSvgBoxes(document, tables.map(({ name }) => name));

  const noScriptText = textWithoutTags(document, new Set(["script", "style"]));
  for (const name of tables.map(({ name }) => name)) assert.ok(noScriptText.includes(name));
  assert.match(noScriptText, /目标不存在或不匹配/u);
  assert.match(noScriptText, /manually supplied relation/u);
  const outsideSvg = textWithoutTags(document, new Set(["script", "style", "svg"]));
  assert.match(outsideSvg, /目标不存在或不匹配/u);
  assert.match(outsideSvg, /manually supplied relation/u);
  assert.ok((outsideSvg.match(/1:1/gu) ?? []).length >= 2, "1:1 is only present in the legend");
  assert.ok((outsideSvg.match(/N:1/gu) ?? []).length >= 2, "N:1 is only present in the legend");
});

test("table details stay open through eight tables, collapse above eight, and expose separate expand-all and collapse-all buttons", async () => {
  for (const count of [7, 8, 9]) {
    const names = Array.from({ length: count }, (_, index) =>
      `detail_table_${String(index).padStart(2, "0")}`);
    const html = await render(erSnapshot({
      tables: names.map((name) => table(name, [column("id", { nullable: false, primaryKey: 1 })])),
    }));
    const document = parseDocument(html);
    const expectedOpen = count <= 8;
    for (const name of names) {
      const detail = detailForTable(document, name);
      assert.equal(
        Object.hasOwn(detail.attrs, "open"),
        expectedOpen,
        `${name} has the wrong default open state at ${count} tables`,
      );
    }

    if (count === 9) {
      const buttons = descendants(document, (node) => node.tag === "button");
      const expandAll = buttons.find((button) =>
        /(?:全部(?:展开|打开)|(?:展开|打开)(?:全部|所有))/u.test(accessibleName(button)));
      const collapseAll = buttons.find((button) =>
        /(?:全部(?:收起|关闭)|(?:收起|关闭)(?:全部|所有))/u.test(accessibleName(button)));
      assert.ok(expandAll, "missing an accessible expand-all button");
      assert.ok(collapseAll, "missing an accessible collapse-all button");
      assert.notEqual(expandAll, collapseAll, "expand-all and collapse-all must be separate controls");
    }
  }
});

test("acyclic SVG layers parents to the right, keeps every outer margin within 40px, and draws relation labels", async () => {
  const tables = [
    table("line_items", [
      column("order_id", { nullable: false }),
      column("catalog_id"),
    ]),
    table("orders", [
      column("id", { nullable: false, primaryKey: 1 }),
      column("account_id", { nullable: false }),
    ], { uniques: [["account_id"]] }),
    table("accounts", [column("id", { nullable: false, primaryKey: 1 })]),
    table("catalog", [column("id", { nullable: false, primaryKey: 1 })]),
  ];
  const foreignKeys = [
    physical("line_items", ["order_id"], "orders", ["id"], { nullable: false }),
    physical("orders", ["account_id"], "accounts", ["id"], {
      nullable: false,
      childUnique: true,
    }),
  ];
  const logicalRelations = [
    logical("line_items", ["catalog_id"], "catalog", ["id"], "catalog link"),
  ];
  const html = await render(erSnapshot({ tables, foreignKeys, logicalRelations }));
  const document = parseDocument(html);
  const svg = descendants(document, (node) => node.tag === "svg")[0];
  assert.ok(svg, "missing inline SVG");
  const boxes = new Map(tables.map(({ name }) => [name, svgTableRectangle(svg, name)]));
  for (const relation of [...foreignKeys, ...logicalRelations]) {
    const child = boxes.get(relation.from);
    const parent = boxes.get(relation.to);
    const childCenter = child.x + child.width / 2;
    const parentCenter = parent.x + parent.width / 2;
    assert.ok(
      parentCenter > childCenter,
      `expected parent ${relation.to} to the right of child ${relation.from}`,
    );
  }

  const viewport = svgViewport(svg);
  const boxValues = [...boxes.values()];
  const left = Math.min(...boxValues.map(({ x }) => x));
  const top = Math.min(...boxValues.map(({ y }) => y));
  const right = Math.max(...boxValues.map(({ x, width }) => x + width));
  const bottom = Math.max(...boxValues.map(({ y, height }) => y + height));
  const margins = {
    left: left - viewport.x,
    top: top - viewport.y,
    right: viewport.x + viewport.width - right,
    bottom: viewport.y + viewport.height - bottom,
  };
  for (const [side, margin] of Object.entries(margins)) {
    assert.ok(margin >= -0.01, `${side} diagram content is clipped by ${-margin}px`);
    assert.ok(margin <= 40.01, `${side} outer margin is ${margin}px, above the 40px limit`);
  }

  const svgText = normalizedText(svg);
  assert.match(svgText, /N:1/u);
  assert.match(svgText, /1:1/u);
  assert.match(svgText, /catalog link/u);
});

test("ER page gives textual empty states and accessible controls without requiring JavaScript", async () => {
  const emptyHtml = await render(erSnapshot());
  assert.match(visibleText(emptyHtml), /(?:没有|无|为空).*(?:表|数据表)|(?:表|数据表).*(?:没有|无|为空)/u);

  const noRelations = erSnapshot({
    tables: [table("standalone", [column("id", { nullable: false, primaryKey: 1 })])],
  });
  const html = await render(noRelations);
  const document = parseDocument(html);
  const text = textWithoutTags(document, new Set(["script", "style"]));
  assert.ok(text.includes("standalone"));
  assert.match(text, /(?:没有|无).*(?:关系|外键)|(?:关系|外键).*(?:没有|无)/u);

  const labels = descendants(document, (node) => node.tag === "label" || node.tag === "legend");
  const labelText = labels.map(normalizedText).join(" ");
  assert.match(labelText, /搜索/u);
  assert.match(labelText, /关系/u);
  const controls = descendants(document, (node) => ["input", "select", "button"].includes(node.tag));
  assert.ok(controls.length >= 4);
  assert.ok(descendants(document, (node) => node.attrs?.["aria-live"] !== undefined).length >= 1);
  assert.ok(html.includes("standalone"), "complete table details are not present before JavaScript runs");
});

test("renderer is deterministic and non-mutating, escapes hostile database/table/column/type/label text, isolates bidi controls, and enforces the offline CSP and responsive/print safety contract", async () => {
  const attack = "ATTACK </script></style><img onerror=x> & **md** [x](https://x.invalid)";
  const hostileTable = `${attack}\u0001\uD800😀中文\u202E`;
  const hostileColumn = `column </script>\u0002\uD800\u202E`;
  const hostileType = `TYPE </style>\u0003\uD800\u202E`;
  const hostileLabel = `LABEL </script><svg onload=x>\u0004\uD800\u202E`;
  const snapshot = erSnapshot({
    name: `${attack}\u202E.sqlite`,
    tables: [
      table(hostileTable, [
        column("id", { nullable: false, primaryKey: 1 }),
        column(hostileColumn, { type: hostileType }),
      ]),
      table("safe_target", [column("id", { nullable: false, primaryKey: 1 })]),
    ],
    foreignKeys: [physical(hostileTable, [hostileColumn], "safe_target", ["id"])],
    logicalRelations: [logical(hostileTable, [hostileColumn], "safe_target", ["id"], hostileLabel)],
  });
  const before = structuredClone(snapshot);
  const first = await render(snapshot);
  const second = await render(structuredClone(snapshot));
  assert.equal(first, second);
  assert.deepEqual(snapshot, before);
  assert.ok(first.indexOf(ER_MARKER) >= 0 && first.indexOf(ER_MARKER) < 512);
  assert.equal(first.includes(attack), false);
  for (const control of ["\u0001", "\u0002", "\u0003", "\u0004", "\uD800"]) {
    assert.equal(first.includes(control), false, `raw unsafe code unit leaked: ${JSON.stringify(control)}`);
  }

  const document = parseDocument(first);
  const text = normalizedText(document);
  assert.ok(text.includes("ATTACK"));
  assert.ok(text.includes("**md**"));
  assert.ok(text.includes("[x](https://x.invalid)"));
  assert.ok(text.includes("😀中文"));
  assert.ok((text.match(/�/gu) ?? []).length >= 7);
  const bidi = descendants(document, (node) => node.tag === "bdi");
  assert.ok(bidi.some((node) => nodeText(node).includes("\u202E")), "bidi controls are not isolated in <bdi>");
  for (const anchor of descendants(document, (node) => node.tag === "a")) {
    assert.doesNotMatch(anchor.attrs.href ?? "", /^(?:https?:)?\/\//iu);
    assert.equal(nodeText(anchor).includes("ATTACK"), false);
  }

  const styles = inlineContents(first, "style");
  const style = styles.join("\n");
  const script = inlineContent(first, "script");
  const changed = await render(erSnapshot({
    name: "DIFFERENT-DATA-SENTINEL.sqlite",
    tables: [table("different", [column("id")])],
  }));
  assert.equal(script, inlineContent(changed, "script"));
  assert.equal(script.includes("DIFFERENT-DATA-SENTINEL"), false);
  assert.equal(script.includes("ATTACK"), false);

  const htmlNode = descendants(document, (node) => node.tag === "html")[0];
  assert.equal(htmlNode.attrs.lang, "zh-CN");
  const viewport = descendants(document, (node) => node.tag === "meta" && node.attrs.name?.toLowerCase() === "viewport")[0];
  assert.match(viewport.attrs.content, /width=device-width/iu);
  const cspMeta = descendants(document, (node) =>
    node.tag === "meta" && node.attrs["http-equiv"]?.toLowerCase() === "content-security-policy");
  assert.equal(cspMeta.length, 1);
  const csp = cspMeta[0].attrs.content;
  assert.match(csp, /(?:^|;)\s*default-src\s+'none'(?:\s*;|$)/u);
  const styleDirective = /(?:^|;)\s*style-src\s+([^;]+)/u.exec(csp)?.[1] ?? "";
  const scriptDirective = /(?:^|;)\s*script-src\s+([^;]+)/u.exec(csp)?.[1] ?? "";
  for (const source of styles) assert.ok(styleDirective.includes(`'${sha256Source(source)}'`));
  assert.ok(scriptDirective.includes(`'${sha256Source(script)}'`));
  assert.equal(csp.includes("unsafe-inline"), false);

  for (const node of descendants(document, (candidate) => candidate.tag !== "#text")) {
    assert.equal(Object.hasOwn(node.attrs, "style"), false, "inline style attribute found");
    for (const name of Object.keys(node.attrs)) assert.equal(/^on/iu.test(name), false, `inline handler ${name} found`);
  }
  assert.equal(
    descendants(document, (node) => ["form", "iframe", "img", "link", "object", "embed", "audio", "video", "source"].includes(node.tag)).length,
    0,
  );
  const scriptNode = descendants(document, (node) => node.tag === "script")[0];
  assert.equal(Object.hasOwn(scriptNode.attrs, "src"), false);
  assert.doesNotMatch(
    script,
    /\binnerHTML\b|\beval\s*\(|\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bsendBeacon\b|\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b/iu,
  );

  assert.match(style, /prefers-color-scheme\s*:\s*dark/iu);
  assert.match(style, /:focus-visible|:focus\b/iu);
  assert.match(style, /overflow-wrap\s*:\s*(?:anywhere|break-word)|word-break\s*:\s*(?:break-word|break-all)/iu);
  assert.match(style, /@media\s+print/iu);
  assert.match(style, /@media\s*\([^)]*max-width\s*:/iu);
  const stickyBlocks = [...style.matchAll(/([^{}]+)\{([^{}]*position\s*:\s*sticky[^{}]*)\}/giu)];
  assert.ok(stickyBlocks.length >= 1, "filter bar is not sticky");
  assert.ok(
    stickyBlocks.some((match) => /background(?:-color)?\s*:\s*(?!transparent)[^;]+/iu.test(match[2])),
    "sticky filter has no opaque background",
  );
  assert.match(script, /beforeprint/u);
  assert.match(script, /afterprint/u);
  assert.match(style.slice(style.search(/@media\s+print/iu)), /details/iu);
  assert.match(style.slice(style.search(/@media\s+print/iu)), /display\s*:\s*block/iu);
});

test("renderer rejects malformed closed snapshots and options with INVALID_ARGUMENT without mutating input or touching the filesystem", async (t) => {
  const { renderErHtml } = await import(ER_VIEW_URL);
  const snapshot = erSnapshot({
    tables: [
      table("parent", [column("id", { nullable: false, primaryKey: 1 })]),
      table("child", [column("parent_id")]),
    ],
    foreignKeys: [physical("child", ["parent_id"], "parent", ["id"])],
  });
  const before = structuredClone(snapshot);
  const observed = temporaryDirectory(t, "pm-er-render-pure-");
  const entriesBefore = readdirSync(observed);
  assert.equal(typeof renderErHtml(snapshot, { generatedAt: GENERATED_AT }), "string");
  assert.deepEqual(snapshot, before);
  assert.deepEqual(readdirSync(observed), entriesBefore);

  const invalidSnapshots = [
    null,
    {},
    { ...snapshot, contract: "wrong" },
    { ...snapshot, version: 2 },
    { ...snapshot, extra: true },
    { ...snapshot, excluded: -1 },
    { ...snapshot, views: null },
    { ...snapshot, tables: null },
    { ...snapshot, tables: [{ ...snapshot.tables[0], extra: true }, snapshot.tables[1]] },
    { ...snapshot, tables: [{ ...snapshot.tables[0], kind: "view" }, snapshot.tables[1]] },
    { ...snapshot, tables: [{ ...snapshot.tables[0], columns: "unknown" }, snapshot.tables[1]] },
    {
      ...snapshot,
      tables: [{ ...snapshot.tables[0], columns: [{ ...snapshot.tables[0].columns[0], extra: true }] }, snapshot.tables[1]],
    },
    { ...snapshot, foreignKeys: [{ ...snapshot.foreignKeys[0], extra: true }] },
    { ...snapshot, foreignKeys: [{ ...snapshot.foreignKeys[0], columns: [] }] },
    { ...snapshot, logicalRelations: [logical("child", ["missing"], "parent", ["id"])] },
    { ...snapshot, logicalRelations: [{ ...logical("child", ["parent_id"], "parent", ["id"]), extra: true }] },
  ];
  for (const invalid of invalidSnapshots) {
    assert.throws(
      () => renderErHtml(invalid, { generatedAt: GENERATED_AT }),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
  }
  for (const options of [null, {}, { generatedAt: "not-a-time" }, { generatedAt: GENERATED_AT, extra: true }]) {
    assert.throws(
      () => renderErHtml(snapshot, options),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
  }
});

test("T-033 leaves the fixed-byte plan and repository renderer behavior unchanged", async () => {
  const { renderPlanHtml } = await import(PLAN_VIEW_URL);
  const { renderRepoHtml } = await import(REPO_VIEW_URL);
  const generatedAt = "2026-01-02T03:04:05.000Z";
  const planSnapshot = {
    contract: "pm.plan-snapshot",
    version: 1,
    project: {
      id: "00000000-0000-4000-8000-000000000033",
      name: "T-033 regression project",
      objective: "Keep export bytes unchanged",
      revision: 2,
    },
    rootId: null,
    nodes: [{
      id: "BASE",
      title: "Baseline task",
      parentId: null,
      description: "",
      category: "general",
      state: "planned",
      acceptance: "",
      evidence: "",
      inputId: null,
      questionIds: [],
      effectivePoints: null,
      children: [],
    }],
    progress: {
      projectId: "00000000-0000-4000-8000-000000000033",
      revision: 2,
      rootId: null,
      status: "missing_weights",
      totalPoints: null,
      completedPoints: null,
      percentage: null,
      knownTotalPoints: 0,
      knownCompletedPoints: 0,
      includedLeafIds: ["BASE"],
      cancelledLeafIds: [],
      missingWeightIds: ["BASE"],
      scopeConflictIds: [],
    },
    openQuestions: [],
  };
  const repoSnapshot = {
    contract: "pm.repo-snapshot",
    version: 1,
    name: "t-033-regression-repo",
    commit: "0123456789abcdef0123456789abcdef01234567",
    excluded: 0,
    entries: [
      { path: "README", kind: "file", size: 7 },
      { path: "src/app.js", kind: "file", size: 33 },
    ],
    changes: null,
  };
  const plan = renderPlanHtml(planSnapshot, { details: true, generatedAt });
  const repo = renderRepoHtml(repoSnapshot, { generatedAt });
  assert.equal(Buffer.byteLength(plan), 25688);
  assert.equal(sha256(plan), "c0a72a752cdfd50232ef0bb9b5f66ff3cfe3afb174f9408cebc05c7c547a169a");
  assert.equal(Buffer.byteLength(repo), 19061);
  assert.equal(sha256(repo), "997a54903e4e7946c00aef805e55b38d74d3e58bb063cc2b8c09ec4f808dabce");
});
