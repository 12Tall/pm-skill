import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { validateBatch, validateProject } from "../src/project-validation.js";
import { prepareSqliteCli } from "../src/sqlite-cli.js";

function scriptError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function parseArguments(argv) {
  if (argv.length !== 2 || argv[0] !== "--project") {
    throw scriptError(
      "INVALID_ARGUMENT",
      "usage: node scripts/seed-project.js --project ROOT",
    );
  }
  if (typeof argv[1] !== "string" || argv[1].trim().length === 0) {
    throw scriptError("INVALID_ARGUMENT", "project must be a non-empty string");
  }
  return argv[1];
}

function loadExample() {
  let value;
  try {
    value = JSON.parse(
      readFileSync(new URL("../examples/pm-skill-project.json", import.meta.url), "utf8"),
    );
  } catch {
    throw scriptError("INVALID_ARGUMENT", "example project JSON is invalid");
  }
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Reflect.ownKeys(value).length !== 2 ||
    !Object.hasOwn(value, "project") ||
    !Object.hasOwn(value, "batch")
  ) {
    throw scriptError("INVALID_ARGUMENT", "example project JSON has invalid keys");
  }
  return {
    project: validateProject(value.project),
    batch: validateBatch(value.batch),
  };
}

export async function run(argv) {
  const projectDir = parseArguments(argv);
  const example = loadExample();
  prepareSqliteCli();
  const { ProjectStore } = await import("../src/project-store.js");
  ProjectStore.initialize(projectDir, example.project);
  const store = new ProjectStore(projectDir);
  try {
    store.apply(example.batch);
    return store.brief();
  } finally {
    store.close();
  }
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message =
    typeof error?.message === "string" && error.message.length > 0
      ? error.message
      : "operation failed";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  try {
    process.stdout.write(`${JSON.stringify(await run(process.argv.slice(2)))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
