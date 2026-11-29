import { createRequire } from "node:module";

const SQLITE_EXPERIMENTAL_MESSAGE =
  "SQLite is an experimental feature and might change at any time";
const SQLITE_EXPERIMENTAL_TYPE = "ExperimentalWarning";
const require = createRequire(import.meta.url);

function defaultLoadSqlite() {
  return require("node:sqlite");
}

export function prepareSqliteCli(loadSqlite = defaultLoadSqlite) {
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = function emitWarningForSqliteCli(...args) {
    if (
      args.length === 4 &&
      args[0] === SQLITE_EXPERIMENTAL_MESSAGE &&
      args[1] === SQLITE_EXPERIMENTAL_TYPE &&
      args[2] === undefined &&
      args[3] === undefined
    ) {
      return;
    }
    return Reflect.apply(originalEmitWarning, process, args);
  };

  try {
    return loadSqlite();
  } finally {
    process.emitWarning = originalEmitWarning;
  }
}
