import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_CONTEXT_WINDOW = 1_000_000;
const RPC_TIMEOUT_MS = 30_000;
const PROTOCOL_EXIT_GRACE_MS = 250;
const MAX_RPC_LINE_BYTES = 8 * 1024 * 1024;
const RPC_ID = "pm-pi-window-models";
const RPC_ARGUMENTS = [
  "--mode",
  "rpc",
  "--no-session",
  "--no-extensions",
  "--no-skills",
];

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function invalidModelList() {
  return codedError("INVALID_MODEL_LIST", "pi returned an invalid model list");
}

function unavailable() {
  return codedError("PI_UNAVAILABLE", "pi is unavailable");
}

function timeout() {
  return codedError("PI_TIMEOUT", "pi model discovery timed out");
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function codePointCompare(left, right) {
  const leftPoints = Array.from(left, (value) => value.codePointAt(0));
  const rightPoints = Array.from(right, (value) => value.codePointAt(0));
  const length = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < length; index += 1) {
    if (leftPoints[index] < rightPoints[index]) return -1;
    if (leftPoints[index] > rightPoints[index]) return 1;
  }
  return leftPoints.length - rightPoints.length;
}

function ownDataValue(object, key) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (descriptor === undefined) return { present: false, value: undefined };
  if (!Object.hasOwn(descriptor, "value")) throw invalidModelList();
  return { present: true, value: descriptor.value };
}

function validModelPart(value, { provider = false } = {}) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    !value.includes("\0") &&
    (!provider || !value.includes("/"))
  );
}

function triggerAtFor(window) {
  const numerator = 7n * BigInt(window);
  return Number((numerator + 9n) / 10n);
}

export function reserveTokensFor(window) {
  if (!Number.isSafeInteger(window) || window <= 0) {
    throw invalid("window must be a positive safe integer");
  }
  return window - triggerAtFor(window) + 1;
}

function normalizedModels(models) {
  if (!Array.isArray(models)) throw invalidModelList();

  const normalized = [];
  const seen = new Set();
  for (let index = 0; index < models.length; index += 1) {
    const entryDescriptor = Object.getOwnPropertyDescriptor(models, String(index));
    if (!entryDescriptor || !Object.hasOwn(entryDescriptor, "value")) {
      throw invalidModelList();
    }
    const entry = entryDescriptor.value;
    if (!isObject(entry)) throw invalidModelList();

    const provider = ownDataValue(entry, "provider");
    const id = ownDataValue(entry, "id");
    if (
      !provider.present ||
      !validModelPart(provider.value, { provider: true }) ||
      !id.present ||
      !validModelPart(id.value)
    ) {
      throw invalidModelList();
    }

    const model = `${provider.value}/${id.value}`;
    if (seen.has(model)) throw invalidModelList();
    seen.add(model);

    const suppliedWindow = ownDataValue(entry, "contextWindow");
    let contextWindow;
    let source;
    if (
      !suppliedWindow.present ||
      suppliedWindow.value === null ||
      suppliedWindow.value === 0
    ) {
      contextWindow = DEFAULT_CONTEXT_WINDOW;
      source = "default";
    } else if (
      Number.isSafeInteger(suppliedWindow.value) &&
      suppliedWindow.value > 0
    ) {
      contextWindow = suppliedWindow.value;
      source = "provider";
    } else {
      throw invalidModelList();
    }

    const reserveTokens = reserveTokensFor(contextWindow);
    normalized.push({
      model,
      contextWindow,
      triggerAt: contextWindow - reserveTokens + 1,
      reserveTokens,
      source,
    });
  }

  normalized.sort((left, right) => codePointCompare(left.model, right.model));
  return normalized;
}

function payloadFromModels(models) {
  const needsWindow = [];
  const modelOverrides = {};
  for (const entry of models) {
    if (entry.source === "default") needsWindow.push(entry.model);
    Object.defineProperty(modelOverrides, entry.model, {
      configurable: true,
      enumerable: true,
      value: { reserveTokens: entry.reserveTokens },
      writable: true,
    });
  }
  return {
    threshold: 0.7,
    models,
    needsWindow,
    settings: { compaction: { modelOverrides } },
  };
}

export function buildCompactionOverrides(models) {
  try {
    return payloadFromModels(normalizedModels(models));
  } catch (error) {
    if (error?.code === "INVALID_MODEL_LIST") throw error;
    throw invalidModelList();
  }
}

function helpPayload() {
  return {
    usage:
      "node hosts/pi/compaction-settings.js [--write --project DIR] [--pi COMMAND] [--model PROVIDER/ID]...",
    options: {
      write: "write selected overrides to DIR/.pi/settings.json",
      project: "existing project directory; required with --write",
      pi: "pi command (default: pi)",
      model: "exact PROVIDER/ID; repeatable",
    },
  };
}

function modelReference(value) {
  if (typeof value !== "string") throw invalid("model must be PROVIDER/ID");
  const separator = value.indexOf("/");
  const provider = separator < 0 ? "" : value.slice(0, separator);
  const id = separator < 0 ? "" : value.slice(separator + 1);
  if (!validModelPart(provider, { provider: true }) || !validModelPart(id)) {
    throw invalid("model must be PROVIDER/ID");
  }
  return value;
}

function optionValue(argv, index) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw invalid("option value is missing");
  }
  if (value.includes("\0")) throw invalid("option value is invalid");
  return value;
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };

  const options = { models: [] };
  const selected = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--write") {
      if (options.write === true) throw invalid("duplicate option");
      options.write = true;
      continue;
    }
    if (token === "--project" || token === "--pi" || token === "--model") {
      const value = optionValue(argv, index);
      index += 1;
      if (token === "--model") {
        const model = modelReference(value);
        if (selected.has(model)) throw invalid("duplicate model");
        selected.add(model);
        options.models.push(model);
        continue;
      }
      const name = token.slice(2);
      if (Object.hasOwn(options, name)) throw invalid("duplicate option");
      if (value.trim().length === 0) throw invalid(`${name} must not be empty`);
      options[name] = value;
      continue;
    }
    if (token === "--help") throw invalid("--help must be used alone");
    if (typeof token !== "string" || !token.startsWith("--")) {
      throw invalid("unexpected positional argument");
    }
    throw invalid("unknown option");
  }

  const write = options.write === true;
  const hasProject = Object.hasOwn(options, "project");
  if (write !== hasProject) {
    throw invalid("--write and --project must be used together");
  }
  return {
    help: false,
    write,
    project: hasProject ? options.project : null,
    pi: Object.hasOwn(options, "pi") ? options.pi : "pi",
    models: options.models,
  };
}

async function existingProjectDirectory(value) {
  const project = resolve(value);
  try {
    const projectStat = await stat(project);
    if (!projectStat.isDirectory()) throw invalid("project must be an existing directory");
  } catch (error) {
    if (error?.code === "INVALID_ARGUMENT") throw error;
    throw invalid("project must be an existing directory");
  }
  return project;
}

function delay(milliseconds) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function processGroupAlive(pid) {
  if (process.platform === "win32" || !Number.isInteger(pid)) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function signalChildTree(child, signal, isClosed) {
  if (process.platform !== "win32" && Number.isInteger(child.pid)) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if (error?.code === "ESRCH") return;
    }
  }
  if (isClosed()) return;
  try {
    child.kill(signal);
  } catch {
    // A failed spawn has no process to kill.
  }
}

async function waitForChildTree(child, isClosed, milliseconds) {
  const deadline = Date.now() + milliseconds;
  while (
    (processGroupAlive(child.pid) || !isClosed()) &&
    Date.now() < deadline
  ) {
    await delay(10);
  }
}

async function stopChild(child, closePromise, isClosed) {
  try {
    child.stdin.end();
  } catch {
    // Continue with process termination.
  }
  await waitForChildTree(child, isClosed, 250);
  if (processGroupAlive(child.pid) || !isClosed()) {
    signalChildTree(child, "SIGTERM", isClosed);
    await waitForChildTree(child, isClosed, 250);
  }
  if (processGroupAlive(child.pid) || !isClosed()) {
    signalChildTree(child, "SIGKILL", isClosed);
    await waitForChildTree(child, isClosed, 250);
  }
  if (!isClosed()) await closePromise;
}

async function queryPiModels(command) {
  let directory;
  let child;
  let closed = false;
  let closeResolve;
  const closePromise = new Promise((resolveClose) => {
    closeResolve = resolveClose;
  });

  try {
    directory = await mkdtemp(join(tmpdir(), "pm-pi-window-"));
    child = spawn(command, RPC_ARGUMENTS, {
      cwd: directory,
      detached: process.platform !== "win32",
      env: process.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    child.once("close", () => {
      closed = true;
      closeResolve();
    });
    child.stderr.resume();

    const models = await new Promise((resolveModels, rejectModels) => {
      let settled = false;
      let matched = false;
      let invalidKind = null;
      let protocolTimer = null;
      let result = null;
      let buffer = Buffer.alloc(0);
      const timer = setTimeout(() => {
        finish(timeout());
      }, RPC_TIMEOUT_MS);

      function finish(error, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (protocolTimer !== null) clearTimeout(protocolTimer);
        if (error) rejectModels(error);
        else resolveModels(value);
      }

      function rejectInvalid(kind) {
        if (settled || matched || invalidKind !== null) return;
        invalidKind = kind;
        if (kind === "response") {
          try {
            child.stdin.end();
          } catch {
            // Cleanup below will still terminate the child.
          }
          finish(invalidModelList());
          return;
        }
        protocolTimer = setTimeout(() => {
          finish(invalidModelList());
        }, PROTOCOL_EXIT_GRACE_MS);
      }

      child.once("error", () => finish(unavailable()));
      child.stdin.on("error", () => {
        if (!matched && invalidKind === null) finish(unavailable());
      });
      child.once("spawn", () => {
        const request = `${JSON.stringify({ id: RPC_ID, type: "get_available_models" })}\n`;
        child.stdin.write(request, (error) => {
          if (error && !matched && invalidKind === null) finish(unavailable());
        });
      });
      child.stdout.on("data", (chunk) => {
        if (matched || invalidKind !== null || settled) return;
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length > MAX_RPC_LINE_BYTES && buffer.indexOf(0x0a) < 0) {
          rejectInvalid("protocol");
          return;
        }
        for (;;) {
          const newline = buffer.indexOf(0x0a);
          if (newline < 0) break;
          let line = buffer.subarray(0, newline);
          buffer = buffer.subarray(newline + 1);
          if (line.at(-1) === 0x0d) line = line.subarray(0, -1);
          if (line.length === 0 || line.length > MAX_RPC_LINE_BYTES) {
            rejectInvalid("protocol");
            return;
          }
          let record;
          try {
            record = JSON.parse(line.toString("utf8"));
          } catch {
            rejectInvalid("protocol");
            return;
          }
          if (!isObject(record)) {
            rejectInvalid("protocol");
            return;
          }
          if (record.type !== "response" || record.id !== RPC_ID) continue;
          if (
            record.command !== "get_available_models" ||
            record.success !== true ||
            !isObject(record.data) ||
            !Array.isArray(record.data.models)
          ) {
            rejectInvalid("response");
            return;
          }
          matched = true;
          result = record.data.models;
          child.stdin.end();
          finish(null, result);
          break;
        }
      });
      child.stdout.once("end", () => {
        if (!matched && invalidKind === null && buffer.length > 0) {
          rejectInvalid("protocol");
        }
      });
      child.once("exit", () => {
        if (settled || matched) return;
        clearTimeout(timer);
        if (protocolTimer !== null) clearTimeout(protocolTimer);
        protocolTimer = setTimeout(() => {
          if (!settled && !matched) finish(unavailable());
        }, PROTOCOL_EXIT_GRACE_MS);
      });
      child.once("close", () => {
        if (settled) return;
        if (matched) {
          finish(null, result);
          return;
        }
        finish(unavailable());
      });
    });
    return models;
  } catch (error) {
    if (
      error?.code === "PI_TIMEOUT" ||
      error?.code === "PI_UNAVAILABLE" ||
      error?.code === "INVALID_MODEL_LIST"
    ) {
      throw error;
    }
    throw unavailable();
  } finally {
    if (child) await stopChild(child, closePromise, () => closed);
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

function selectModels(payload, requested) {
  if (requested.length === 0) return payload;
  const requestedSet = new Set(requested);
  const available = new Set(payload.models.map((entry) => entry.model));
  for (const model of requested) {
    if (!available.has(model)) {
      throw codedError("MODEL_NOT_FOUND", "requested model was not found");
    }
  }
  return payloadFromModels(
    payload.models.filter((entry) => requestedSet.has(entry.model)),
  );
}

async function lstatOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function invalidSettings(message = "settings.json is invalid") {
  return codedError("INVALID_SETTINGS", message);
}

function unsafePath(message = "settings path is unsafe") {
  return codedError("UNSAFE_PATH", message);
}

function validateSettingsObject(value) {
  if (!isObject(value)) throw invalidSettings();
  if (Object.hasOwn(value, "compaction") && !isObject(value.compaction)) {
    throw invalidSettings();
  }
  const compaction = value.compaction;
  if (
    compaction !== undefined &&
    Object.hasOwn(compaction, "modelOverrides") &&
    !isObject(compaction.modelOverrides)
  ) {
    throw invalidSettings();
  }
  const overrides = compaction?.modelOverrides;
  if (overrides !== undefined) {
    for (const entry of Object.values(overrides)) {
      if (!isObject(entry)) throw invalidSettings();
    }
  }
  return value;
}

async function readSettings(path, settingsStat) {
  if (settingsStat === null) return { value: {}, text: null, mode: 0o600 };
  if (settingsStat.isSymbolicLink()) throw unsafePath();
  if (!settingsStat.isFile()) throw invalidSettings();
  try {
    const text = await readFile(path, "utf8");
    return {
      value: validateSettingsObject(JSON.parse(text)),
      text,
      mode: settingsStat.mode & 0o7777,
    };
  } catch (error) {
    if (error?.code === "UNSAFE_PATH" || error?.code === "INVALID_SETTINGS") {
      throw error;
    }
    throw invalidSettings();
  }
}

function mergedSettings(current, payload) {
  const currentCompaction = current.compaction ?? {};
  const currentOverrides = currentCompaction.modelOverrides ?? {};
  const modelOverrides = { ...currentOverrides };
  for (const entry of payload.models) {
    const existing = Object.hasOwn(currentOverrides, entry.model)
      ? currentOverrides[entry.model]
      : {};
    Object.defineProperty(modelOverrides, entry.model, {
      configurable: true,
      enumerable: true,
      value: { ...existing, reserveTokens: entry.reserveTokens },
      writable: true,
    });
  }
  return {
    ...current,
    compaction: {
      ...currentCompaction,
      modelOverrides,
    },
  };
}

async function ensureSettingsDirectory(path) {
  let directoryStat = await lstatOrNull(path);
  if (directoryStat === null) {
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    directoryStat = await lstatOrNull(path);
  }
  if (directoryStat?.isSymbolicLink() || !directoryStat?.isDirectory()) {
    throw unsafePath();
  }
}

function sameSettingsStat(left, right) {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

async function assertSettingsUnchanged(path, expectedStat, expectedText) {
  let before;
  try {
    before = await lstatOrNull(path);
  } catch {
    throw invalidSettings("settings.json changed while writing");
  }
  if (before?.isSymbolicLink()) throw unsafePath();
  if (expectedStat === null || before === null) {
    if (expectedStat !== before) {
      throw invalidSettings("settings.json changed while writing");
    }
    return;
  }
  if (!before.isFile() || !sameSettingsStat(expectedStat, before)) {
    throw invalidSettings("settings.json changed while writing");
  }

  let latestText;
  let after;
  try {
    latestText = await readFile(path, "utf8");
    after = await lstatOrNull(path);
  } catch {
    throw invalidSettings("settings.json changed while writing");
  }
  if (after?.isSymbolicLink()) throw unsafePath();
  if (
    after === null ||
    !after.isFile() ||
    !sameSettingsStat(before, after) ||
    latestText !== expectedText
  ) {
    throw invalidSettings("settings.json changed while writing");
  }
}

async function atomicWrite(path, content, mode, beforeRename) {
  const directory = dirname(path);
  const temporary = join(
    directory,
    `.settings.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle = null;
  try {
    handle = await open(temporary, "wx", mode);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.chmod(mode);
    await handle.close();
    handle = null;
    await beforeRename();
    await rename(temporary, path);
  } catch (error) {
    if (error?.code === "UNSAFE_PATH" || error?.code === "INVALID_SETTINGS") {
      throw error;
    }
    throw invalidSettings("settings.json could not be written");
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
  }
}

async function writeProjectSettings(project, payload) {
  const settingsDirectory = join(project, ".pi");
  let directoryStat;
  try {
    directoryStat = await lstatOrNull(settingsDirectory);
  } catch {
    throw unsafePath();
  }
  if (directoryStat?.isSymbolicLink()) throw unsafePath();
  if (directoryStat !== null && !directoryStat.isDirectory()) throw unsafePath();

  const settingsPath = join(settingsDirectory, "settings.json");
  let settingsStat = null;
  if (directoryStat !== null) {
    try {
      settingsStat = await lstatOrNull(settingsPath);
    } catch {
      throw invalidSettings();
    }
    if (settingsStat?.isSymbolicLink()) throw unsafePath();
  }

  const current = await readSettings(settingsPath, settingsStat);
  const content = `${JSON.stringify(mergedSettings(current.value, payload), null, 2)}\n`;

  try {
    await ensureSettingsDirectory(settingsDirectory);
    const verifyUnchanged = () =>
      assertSettingsUnchanged(settingsPath, settingsStat, current.text);
    if (current.text === content) {
      await verifyUnchanged();
      return settingsPath;
    }
    await atomicWrite(
      settingsPath,
      content,
      current.mode,
      verifyUnchanged,
    );
    return settingsPath;
  } catch (error) {
    if (error?.code === "UNSAFE_PATH" || error?.code === "INVALID_SETTINGS") {
      throw error;
    }
    throw invalidSettings("settings.json could not be written");
  }
}

async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();

  const project = parsed.write
    ? await existingProjectDirectory(parsed.project)
    : null;
  const models = await queryPiModels(parsed.pi);
  const payload = selectModels(buildCompactionOverrides(models), parsed.models);
  const written = project === null
    ? null
    : await writeProjectSettings(project, payload);
  return { ...payload, written };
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
