import { invalidKeysMessage } from "./key-errors.js";
import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { basename, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const MAX_TABLES = 500;
const MAX_COLUMNS = 10000;
const MAX_LOGICAL_RELATIONS = 1000;
const OPTION_KEYS = ["dbFile", "relations", "exclude"];
const RELATIONS_KEYS = ["version", "relations"];
const RELATION_REQUIRED_KEYS = ["from", "columns", "to", "toColumns"];
const RELATION_KEYS = [...RELATION_REQUIRED_KEYS, "label"];

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function dataObject(value, allowedKeys, name, { required = allowedKeys } = {}) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be an object`);
  }
  const keys = Reflect.ownKeys(value);
  if (
    keys.some((key) => typeof key !== "string" || !allowedKeys.includes(key)) ||
    required.some((key) => !keys.includes(key))
  ) {
    throw invalid(
      invalidKeysMessage(
        name,
        keys,
        required,
        allowedKeys.filter((key) => !required.includes(key)),
      ),
    );
  }
  const result = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw invalid(`${name} has invalid properties`);
    }
    result[key] = descriptor.value;
  }
  return result;
}

function dataArray(value, name, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Array.isArray(value)) throw invalid(`${name} must be an array`);
  if (!Number.isSafeInteger(value.length) || value.length > maximum) {
    throw invalid(`${name} is too large`);
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1) {
    throw invalid(`${name} must be a dense array`);
  }
  const result = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw invalid(`${name} must be a dense data array`);
    }
    result.push(descriptor.value);
  }
  if (
    keys.some(
      (key) =>
        typeof key === "symbol" ||
        (key !== "length" &&
          (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)),
    )
  ) {
    throw invalid(`${name} has invalid properties`);
  }
  return result;
}

function textValue(value, name, { empty = true } = {}) {
  if (
    typeof value !== "string" ||
    value.includes("\0") ||
    (!empty && value.length === 0)
  ) {
    throw invalid(`${name} must be a string`);
  }
  return value;
}

function plainOptions(value) {
  const options = dataObject(value, OPTION_KEYS, "options", {
    required: ["dbFile"],
  });
  return options;
}

function databaseFile(value) {
  const path = resolve(textValue(value, "dbFile", { empty: false }));
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    throw invalid("dbFile must be an existing regular file");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw invalid("dbFile must be an existing non-symbolic regular file");
  }
  return path;
}

function identifierList(value, name) {
  const values = dataArray(value, name, MAX_COLUMNS).map((entry, index) =>
    textValue(entry, `${name}[${index}]`),
  );
  if (values.length === 0) throw invalid(`${name} must not be empty`);
  return values;
}

function validateRelations(value) {
  if (value === undefined) return [];
  const container = dataObject(value, RELATIONS_KEYS, "relations");
  if (container.version !== 1) {
    throw invalid("relations.version must be 1");
  }
  return dataArray(
    container.relations,
    "relations.relations",
    MAX_LOGICAL_RELATIONS,
  ).map((value, index) => {
    const relation = dataObject(
      value,
      RELATION_KEYS,
      `relations.relations[${index}]`,
      { required: RELATION_REQUIRED_KEYS },
    );
    const columns = identifierList(
      relation.columns,
      `relations.relations[${index}].columns`,
    );
    const toColumns = identifierList(
      relation.toColumns,
      `relations.relations[${index}].toColumns`,
    );
    if (columns.length !== toColumns.length) {
      throw invalid(`relations.relations[${index}] column counts do not match`);
    }
    const label = Object.hasOwn(relation, "label")
      ? textValue(relation.label, `relations.relations[${index}].label`)
      : "";
    if ([...label].length > 200) {
      throw invalid(`relations.relations[${index}].label is too long`);
    }
    return {
      from: textValue(
        relation.from,
        `relations.relations[${index}].from`,
      ),
      columns,
      to: textValue(relation.to, `relations.relations[${index}].to`),
      toColumns,
      label,
    };
  });
}

function checkedOptions(value) {
  const options = plainOptions(value);
  const exclude = dataArray(
    options.exclude === undefined ? [] : options.exclude,
    "exclude",
  ).map((entry, index) => textValue(entry, `exclude[${index}]`));
  return {
    file: databaseFile(options.dbFile),
    relations: validateRelations(options.relations),
    exclude,
  };
}

function asciiKey(value) {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    result += code >= 0x41 && code <= 0x5a
      ? String.fromCharCode(code + 0x20)
      : value[index];
  }
  return result;
}

function hasSqlitePrefix(value) {
  return asciiKey(value).startsWith("sqlite_");
}

function compareUtf8(left, right) {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function compareLists(left, right) {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const order = compareUtf8(left[index], right[index]);
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

function safeDatabaseInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw codedError("INVALID_DATABASE", `${name} is invalid`);
  }
  return value;
}

function databaseText(value, name, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (typeof value !== "string" || value.includes("\0")) {
    throw codedError("INVALID_DATABASE", `${name} is invalid`);
  }
  return value;
}

function tableCatalog(db) {
  const rows = db
    .prepare(
      `SELECT "schema" AS schema_name, name, type, ncol, wr, strict
       FROM pragma_table_list
       WHERE "schema" = 'main'`,
    )
    .all();
  const entries = rows.map((row, index) => {
    if (row.schema_name !== "main") {
      throw codedError("INVALID_DATABASE", "database schema catalog is invalid");
    }
    const name = databaseText(row.name, `table catalog name ${index}`);
    const type = databaseText(row.type, `table catalog type ${index}`);
    if (!["table", "view", "virtual", "shadow"].includes(type)) {
      throw codedError("INVALID_DATABASE", "database schema catalog is invalid");
    }
    const ncol = safeDatabaseInteger(row.ncol, `table catalog ncol ${index}`);
    const withoutRowid = safeDatabaseInteger(
      row.wr,
      `table catalog wr ${index}`,
    );
    const strict = safeDatabaseInteger(
      row.strict,
      `table catalog strict ${index}`,
    );
    if (![0, 1].includes(withoutRowid) || ![0, 1].includes(strict)) {
      throw codedError("INVALID_DATABASE", "database schema catalog is invalid");
    }
    return { name, type, ncol, withoutRowid, strict };
  });
  entries.sort((left, right) => compareUtf8(left.name, right.name));
  return entries;
}

function mapByAsciiName(entries) {
  const result = new Map();
  for (const entry of entries) {
    const key = asciiKey(entry.name);
    if (result.has(key)) {
      throw codedError("INVALID_DATABASE", "database object names are ambiguous");
    }
    result.set(key, entry);
  }
  return result;
}

function isUnavailableVirtualTable(error) {
  const message = String(error?.message ?? "");
  return /no such module|vtable constructor failed|virtual table.*not found/i.test(
    message,
  );
}

function readRawColumns(db, meta) {
  let rows;
  try {
    rows = db
      .prepare(
        `SELECT cid, name, type, "notnull" AS not_null, pk, hidden
         FROM pragma_table_xinfo(?)
         ORDER BY cid`,
      )
      .all(meta.name);
  } catch (error) {
    if (meta.type === "virtual" && isUnavailableVirtualTable(error)) return null;
    throw error;
  }
  if (rows.length !== meta.ncol) {
    throw codedError("INVALID_DATABASE", "database column catalog is inconsistent");
  }
  return rows
    .map((row, index) => {
      const cid = safeDatabaseInteger(row.cid, `column cid ${index}`);
      const name = databaseText(row.name, `column name ${index}`);
      const type = databaseText(row.type, `column type ${index}`);
      const notNull = safeDatabaseInteger(
        row.not_null,
        `column notnull ${index}`,
      );
      const primaryKey = safeDatabaseInteger(row.pk, `column pk ${index}`);
      const hidden = safeDatabaseInteger(row.hidden, `column hidden ${index}`);
      if (![0, 1].includes(notNull) || ![0, 1, 2, 3].includes(hidden)) {
        throw codedError("INVALID_DATABASE", "database column catalog is invalid");
      }
      return { cid, name, type, notNull, primaryKey, hidden };
    })
    .filter(({ hidden }) => hidden !== 1);
}

function readIndexes(db, meta) {
  let rows;
  try {
    rows = db
      .prepare(
        `SELECT seq, name, "unique" AS is_unique, origin, partial
         FROM pragma_index_list(?)
         ORDER BY seq`,
      )
      .all(meta.name);
  } catch (error) {
    if (meta.type === "virtual" && isUnavailableVirtualTable(error)) return [];
    throw error;
  }
  return rows.map((row, index) => {
    const seq = safeDatabaseInteger(row.seq, `index seq ${index}`);
    const name = databaseText(row.name, `index name ${index}`);
    const unique = safeDatabaseInteger(
      row.is_unique,
      `index unique ${index}`,
    );
    const origin = databaseText(row.origin, `index origin ${index}`);
    const partial = safeDatabaseInteger(
      row.partial,
      `index partial ${index}`,
    );
    if (![0, 1].includes(unique) || ![0, 1].includes(partial)) {
      throw codedError("INVALID_DATABASE", "database index catalog is invalid");
    }
    return { seq, name, unique, origin, partial };
  });
}

function readIndexColumns(db, index) {
  const rows = db
    .prepare(
      `SELECT seqno, cid, name, key
       FROM pragma_index_xinfo(?)
       ORDER BY seqno`,
    )
    .all(index.name);
  const columns = [];
  for (let offset = 0; offset < rows.length; offset += 1) {
    const row = rows[offset];
    safeDatabaseInteger(row.seqno, `index column seq ${offset}`);
    if (!Number.isSafeInteger(row.cid)) {
      throw codedError("INVALID_DATABASE", "database index column is invalid");
    }
    const key = safeDatabaseInteger(row.key, `index column key ${offset}`);
    if (![0, 1].includes(key)) {
      throw codedError("INVALID_DATABASE", "database index column is invalid");
    }
    if (key === 0) continue;
    if (row.cid < 0 || typeof row.name !== "string") return null;
    columns.push(databaseText(row.name, `index column name ${offset}`));
  }
  return columns.length === 0 ? null : columns;
}

function uniqueLists(db, indexes) {
  const lists = [];
  for (const index of indexes) {
    if (index.unique !== 1 || index.origin === "pk" || index.partial === 1) {
      continue;
    }
    const columns = readIndexColumns(db, index);
    if (columns !== null) lists.push(columns);
  }
  lists.sort(compareLists);
  const deduplicated = [];
  for (const columns of lists) {
    if (
      deduplicated.length === 0 ||
      compareLists(deduplicated.at(-1), columns) !== 0
    ) {
      deduplicated.push(columns);
    }
  }
  return deduplicated;
}

function readTable(db, meta) {
  const rawColumns = readRawColumns(db, meta);
  if (rawColumns === null) {
    return {
      name: meta.name,
      kind: "virtual",
      columns: null,
      uniques: [],
      primaryKey: [],
      columnByName: null,
    };
  }
  const indexes = readIndexes(db, meta);
  const primaryRows = rawColumns
    .filter(({ primaryKey }) => primaryKey > 0)
    .sort((left, right) => left.primaryKey - right.primaryKey);
  if (
    primaryRows.some(
      (column, index) => column.primaryKey !== index + 1,
    )
  ) {
    throw codedError("INVALID_DATABASE", "database primary key order is invalid");
  }
  const rowidAlias =
    meta.withoutRowid === 0 &&
    primaryRows.length === 1 &&
    primaryRows[0].type.trim().toUpperCase() === "INTEGER" &&
    !indexes.some(({ origin }) => origin === "pk");
  const columns = rawColumns.map((column) => ({
    name: column.name,
    type: column.type,
    nullable:
      column.notNull !== 1 &&
      !(
        column.primaryKey > 0 &&
        (meta.withoutRowid === 1 || meta.strict === 1 || rowidAlias)
      ),
    primaryKey: column.primaryKey === 0 ? null : column.primaryKey,
    generated: column.hidden === 2 || column.hidden === 3,
  }));
  const columnByName = mapByAsciiName(columns);
  return {
    name: meta.name,
    kind: meta.type === "virtual" ? "virtual" : "table",
    columns,
    uniques: uniqueLists(db, indexes),
    primaryKey: primaryRows.map(({ name }) => name),
    columnByName,
  };
}

function sameColumnSet(left, right) {
  if (left.length !== right.length) return false;
  const leftKeys = new Set(left.map(asciiKey));
  const rightKeys = new Set(right.map(asciiKey));
  if (leftKeys.size !== left.length || rightKeys.size !== right.length) {
    return false;
  }
  if (leftKeys.size !== rightKeys.size) return false;
  return [...leftKeys].every((key) => rightKeys.has(key));
}

function childIsUnique(table, columns) {
  if (table.columns === null) return false;
  if (sameColumnSet(columns, table.primaryKey)) return true;
  return table.uniques.some((unique) => sameColumnSet(columns, unique));
}

function readForeignKeyRows(db, table) {
  try {
    return db
      .prepare(
        `SELECT id, seq, "table" AS target_table, "from" AS source_column,
                "to" AS target_column, on_update, on_delete
         FROM pragma_foreign_key_list(?)
         ORDER BY id, seq`,
      )
      .all(table.name);
  } catch (error) {
    if (table.kind === "virtual" && isUnavailableVirtualTable(error)) return [];
    throw error;
  }
}

function compareForeignKeys(left, right) {
  for (const [a, b] of [
    [left.from, right.from],
    [left.to, right.to],
  ]) {
    const order = compareUtf8(a, b);
    if (order !== 0) return order;
  }
  let order = compareLists(left.columns, right.columns);
  if (order !== 0) return order;
  order = compareLists(left.toColumns ?? [], right.toColumns ?? []);
  if (order !== 0) return order;
  order = compareUtf8(left.onUpdate, right.onUpdate);
  if (order !== 0) return order;
  return compareUtf8(left.onDelete, right.onDelete);
}

function physicalRelations({ db, includedTables, tableByName, hiddenNames, excluded }) {
  const relations = [];
  for (const table of includedTables) {
    const rows = readForeignKeyRows(db, table);
    const groups = new Map();
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      const id = safeDatabaseInteger(row.id, `foreign key id ${index}`);
      const seq = safeDatabaseInteger(row.seq, `foreign key seq ${index}`);
      const target = databaseText(
        row.target_table,
        `foreign key target ${index}`,
      );
      const source = databaseText(
        row.source_column,
        `foreign key source ${index}`,
      );
      const targetColumn = databaseText(
        row.target_column,
        `foreign key target column ${index}`,
        { nullable: true },
      );
      const onUpdate = databaseText(
        row.on_update,
        `foreign key update action ${index}`,
      );
      const onDelete = databaseText(
        row.on_delete,
        `foreign key delete action ${index}`,
      );
      const group = groups.get(id) ?? [];
      group.push({ seq, target, source, targetColumn, onUpdate, onDelete });
      groups.set(id, group);
    }
    for (const group of groups.values()) {
      group.sort((left, right) => left.seq - right.seq);
      if (group.some((entry, index) => entry.seq !== index)) {
        throw codedError("INVALID_DATABASE", "foreign key order is invalid");
      }
      const declaredTarget = group[0].target;
      if (
        group.some(
          (entry) =>
            entry.target !== declaredTarget ||
            entry.onUpdate !== group[0].onUpdate ||
            entry.onDelete !== group[0].onDelete,
        )
      ) {
        throw codedError("INVALID_DATABASE", "foreign key definition is invalid");
      }
      const targetKey = asciiKey(declaredTarget);
      if (hiddenNames.has(targetKey) || excluded.has(targetKey)) continue;
      const targetTable = tableByName.get(targetKey) ?? null;
      const columns = group.map(({ source }) => source);
      const childColumnsExist =
        table.columns !== null &&
        columns.every((name) => table.columnByName.has(asciiKey(name)));
      const explicit = group.every(({ targetColumn }) => targetColumn !== null);
      const omitted = group.every(({ targetColumn }) => targetColumn === null);
      let toColumns = null;
      let resolved = false;
      if (explicit) {
        toColumns = group.map(({ targetColumn }) => targetColumn);
        resolved =
          childColumnsExist &&
          targetTable !== null &&
          targetTable.columns !== null &&
          toColumns.length === columns.length &&
          toColumns.every((name) =>
            targetTable.columnByName.has(asciiKey(name)),
          );
      } else if (
        omitted &&
        targetTable !== null &&
        targetTable.columns !== null
      ) {
        if (
          targetTable.primaryKey.length > 0 &&
          targetTable.primaryKey.length === columns.length
        ) {
          toColumns = [...targetTable.primaryKey];
          resolved = childColumnsExist;
        }
      }
      const nullable =
        table.columns === null ||
        columns.some(
          (name) => table.columnByName.get(asciiKey(name))?.nullable !== false,
        );
      relations.push({
        from: table.name,
        columns,
        to: targetTable?.name ?? declaredTarget,
        toColumns,
        resolved,
        nullable,
        childUnique: childIsUnique(table, columns),
        onUpdate: group[0].onUpdate,
        onDelete: group[0].onDelete,
      });
    }
  }
  relations.sort(compareForeignKeys);
  return relations;
}

function canonicalColumn(table, value, name) {
  if (table.columns === null) {
    throw invalid(`${name} cannot be validated because table columns are unknown`);
  }
  const column = table.columnByName.get(asciiKey(value));
  if (!column) throw invalid(`${name} does not exist`);
  return column.name;
}

function logicalRelations(rawRelations, tableMetaByName, tableByName, excluded) {
  const result = [];
  for (let index = 0; index < rawRelations.length; index += 1) {
    const relation = rawRelations[index];
    const fromMeta = tableMetaByName.get(asciiKey(relation.from));
    const toMeta = tableMetaByName.get(asciiKey(relation.to));
    if (!fromMeta || !toMeta) {
      throw invalid(`relations.relations[${index}] references an unknown table`);
    }
    const fromTable = tableByName.get(asciiKey(fromMeta.name));
    const toTable = tableByName.get(asciiKey(toMeta.name));
    if (!fromTable || !toTable) {
      throw codedError("INVALID_DATABASE", "logical relation table metadata is unavailable");
    }
    const columns = relation.columns.map((column, columnIndex) =>
      canonicalColumn(
        fromTable,
        column,
        `relations.relations[${index}].columns[${columnIndex}]`,
      ),
    );
    const toColumns = relation.toColumns.map((column, columnIndex) =>
      canonicalColumn(
        toTable,
        column,
        `relations.relations[${index}].toColumns[${columnIndex}]`,
      ),
    );
    if (
      excluded.has(asciiKey(fromMeta.name)) ||
      excluded.has(asciiKey(toMeta.name))
    ) {
      continue;
    }
    result.push({
      from: fromMeta.name,
      columns,
      to: toMeta.name,
      toColumns,
      label: relation.label,
    });
  }
  return result;
}

function snapshotInTransaction(db, checked) {
  const catalog = tableCatalog(db);
  const eligibleMeta = catalog.filter(
    ({ name, type }) =>
      !hasSqlitePrefix(name) && (type === "table" || type === "virtual"),
  );
  const tableMetaByName = mapByAsciiName(eligibleMeta);
  const hiddenNames = new Set(
    catalog
      .filter(({ name, type }) => hasSqlitePrefix(name) || type === "shadow")
      .map(({ name }) => asciiKey(name)),
  );
  const excluded = new Set();
  for (let index = 0; index < checked.exclude.length; index += 1) {
    const match = tableMetaByName.get(asciiKey(checked.exclude[index]));
    if (!match) {
      throw codedError("NOT_FOUND", `excluded table was not found`);
    }
    excluded.add(asciiKey(match.name));
  }
  const includedMeta = eligibleMeta.filter(
    ({ name }) => !excluded.has(asciiKey(name)),
  );
  if (includedMeta.length > MAX_TABLES) {
    throw codedError("TOO_LARGE", "database snapshot exceeds 500 tables");
  }
  const neededNames = new Set(includedMeta.map(({ name }) => asciiKey(name)));
  for (let index = 0; index < checked.relations.length; index += 1) {
    const relation = checked.relations[index];
    const fromMeta = tableMetaByName.get(asciiKey(relation.from));
    const toMeta = tableMetaByName.get(asciiKey(relation.to));
    if (!fromMeta || !toMeta) {
      throw invalid(`relations.relations[${index}] references an unknown table`);
    }
    neededNames.add(asciiKey(fromMeta.name));
    neededNames.add(asciiKey(toMeta.name));
  }

  const tableByName = new Map();
  let columnCount = 0;
  for (const meta of eligibleMeta) {
    const key = asciiKey(meta.name);
    if (!neededNames.has(key)) continue;
    const table = readTable(db, meta);
    tableByName.set(key, table);
    if (!excluded.has(key)) {
      columnCount += table.columns?.length ?? 0;
      if (!Number.isSafeInteger(columnCount) || columnCount > MAX_COLUMNS) {
        throw codedError("TOO_LARGE", "database snapshot exceeds 10000 columns");
      }
    }
  }
  const includedTables = includedMeta.map((meta) => {
    const table = tableByName.get(asciiKey(meta.name));
    if (!table) {
      throw codedError("INVALID_DATABASE", "table metadata is unavailable");
    }
    return table;
  });
  const foreignKeys = physicalRelations({
    db,
    includedTables,
    tableByName,
    hiddenNames,
    excluded,
  });
  const suppliedRelations = logicalRelations(
    checked.relations,
    tableMetaByName,
    tableByName,
    excluded,
  );
  const views = catalog
    .filter(({ name, type }) => type === "view" && !hasSqlitePrefix(name))
    .map(({ name }) => name)
    .sort(compareUtf8);
  return {
    contract: "pm.er-snapshot",
    version: 1,
    name: basename(checked.file),
    excluded: excluded.size,
    views,
    tables: includedTables.map(({ name, kind, columns, uniques }) => ({
      name,
      kind,
      columns,
      uniques,
    })),
    foreignKeys,
    logicalRelations: suppliedRelations,
  };
}

function requireSqliteHeader(path) {
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY);
    const header = Buffer.alloc(16);
    const bytes = readSync(descriptor, header, 0, header.length, 0);
    if (
      bytes !== header.length ||
      !header.equals(Buffer.from("SQLite format 3\0", "binary"))
    ) {
      throw codedError(
        "INVALID_DATABASE",
        "database is not a valid readable SQLite database",
      );
    }
  } catch (error) {
    if (error?.code === "INVALID_DATABASE") throw error;
    throw codedError(
      "INVALID_DATABASE",
      "database is not a valid readable SQLite database",
    );
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function primarySqliteCode(error) {
  return Number.isInteger(error?.errcode) ? error.errcode & 0xff : null;
}

function mapDatabaseError(error) {
  if (
    typeof error?.code === "string" &&
    [
      "INVALID_ARGUMENT",
      "NOT_FOUND",
      "TOO_LARGE",
      "INVALID_DATABASE",
      "BUSY",
    ].includes(error.code)
  ) {
    return error;
  }
  const primary = primarySqliteCode(error);
  if (
    primary === 5 ||
    primary === 6 ||
    /database (?:is )?locked|database table is locked/i.test(
      String(error?.message ?? ""),
    )
  ) {
    return codedError("BUSY", "database remained busy for more than 5 seconds");
  }
  return codedError("INVALID_DATABASE", "database is not a valid readable SQLite database");
}

export function readErSnapshot(options) {
  const checked = checkedOptions(options);
  requireSqliteHeader(checked.file);
  let db;
  try {
    db = new DatabaseSync(checked.file, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA query_only = ON");
    db.exec("BEGIN");
    try {
      const snapshot = snapshotInTransaction(db, checked);
      db.exec("COMMIT");
      return snapshot;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original read error.
      }
      throw error;
    }
  } catch (error) {
    throw mapDatabaseError(error);
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // The operation result already determines the public outcome.
      }
    }
  }
}
