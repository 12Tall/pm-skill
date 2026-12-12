import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import { buildSchedule, selectScheduleRoot } from "./gantt-schedule.js";
import { renderGanttHtml } from "./gantt-view.js";
import { renderPlanHtml } from "./html-view.js";
import { createWorkCalendar, systemTimeZone } from "./work-calendar.js";
import { gitEnvironment, readRepoSnapshot } from "./repo-snapshot.js";
import { renderRepoHtml } from "./repo-view.js";

const PLAN_MARKER = "<!-- pm-skill:plan-html v1 -->";
const REPO_MARKER = "<!-- pm-skill:repo-html v1 -->";
const GANTT_MARKER = "<!-- pm-skill:gantt-html v1 -->";
const ER_MARKER = "<!-- pm-skill:er-html v1 -->";
const PLAN_MARKER_BYTES = Buffer.from(PLAN_MARKER, "utf8");
const REPO_MARKER_BYTES = Buffer.from(REPO_MARKER, "utf8");
const GANTT_MARKER_BYTES = Buffer.from(GANTT_MARKER, "utf8");
const ER_MARKER_BYTES = Buffer.from(ER_MARKER, "utf8");
const MAX_RELATIONS_BYTES = 1024 * 1024;
const MAX_CALENDAR_BYTES = 1024 * 1024;

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return cliError("INVALID_ARGUMENT", message);
}

function helpPayload() {
  return {
    usage:
      "node src/html-cli.js export --project ROOT [--out FILE] [--root ID] [--no-details]\nnode src/html-cli.js repo --project ROOT [--out FILE] [--ref REF] [--exclude PATH]... [--worktree]\nnode src/html-cli.js gantt --project ROOT [--calendar-file FILE] [--out FILE] [--root ID] [--points-per-day N] [--time-zone ZONE | --continuous]\nnode src/html-cli.js er --db FILE --out FILE [--relations FILE] [--exclude TABLE]...",
    command: {
      export:
        "export --project ROOT [--out FILE] [--root ID] [--no-details]",
      repo:
        "repo --project ROOT [--out FILE] [--ref REF] [--exclude PATH]... [--worktree]",
      gantt:
        "gantt --project ROOT [--calendar-file FILE] [--out FILE] [--root ID] [--points-per-day N] [--time-zone ZONE | --continuous]",
      er: "er --db FILE --out FILE [--relations FILE] [--exclude TABLE]...",
    },
  };
}

function parseArguments(argv) {
  if (
    (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) ||
    (argv.length === 2 &&
      ["export", "repo", "gantt", "er"].includes(argv[0]) &&
      argv[1] === "--help")
  ) {
    return { help: true };
  }
  if (argv.length === 0) throw invalid("a command is required");
  if (!["export", "repo", "gantt", "er"].includes(argv[0])) {
    throw invalid(unknownCommandMessage(["export", "repo", "gantt", "er"]));
  }

  const command = argv[0];
  const options = ["repo", "er"].includes(command) ? { exclude: [] } : {};
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (command === "export" && token === "--no-details") {
      if (Object.hasOwn(options, "noDetails")) {
        throw invalid("duplicate option");
      }
      options.noDetails = true;
      continue;
    }
    if (command === "repo" && token === "--worktree") {
      if (Object.hasOwn(options, "worktree")) {
        throw invalid("duplicate option");
      }
      options.worktree = true;
      continue;
    }
    if (command === "gantt" && token === "--continuous") {
      if (Object.hasOwn(options, "continuous")) {
        throw invalid("duplicate option");
      }
      options.continuous = true;
      continue;
    }
    const valueOptions =
      command === "export"
        ? ["--project", "--out", "--root"]
        : command === "repo"
          ? ["--project", "--out", "--ref", "--exclude"]
          : command === "gantt"
            ? [
                "--project",
                "--out",
                "--root",
                "--points-per-day",
                "--time-zone",
                "--calendar-file",
              ]
            : ["--db", "--out", "--relations", "--exclude"];
    if (!valueOptions.includes(token)) {
      const flagOption =
        command === "export"
          ? ["--no-details"]
          : command === "repo"
            ? ["--worktree"]
            : command === "gantt"
              ? ["--continuous"]
              : [];
      throw invalid(
        unknownOptionMessage(
          [...valueOptions, ...flagOption],
          "unknown option or positional argument",
        ),
      );
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    const name = token.slice(2);
    if (name === "exclude") {
      options.exclude.push(value);
    } else {
      if (Object.hasOwn(options, name)) throw invalid("duplicate option");
      options[name] = value;
    }
    index += 1;
  }
  if (command === "er") {
    const missing = ["db", "out"].filter((name) => !Object.hasOwn(options, name));
    if (missing.length > 0) {
      throw invalid(missingOptionMessage(missing));
    }
  } else if (!Object.hasOwn(options, "project")) {
    throw invalid(missingOptionMessage(["project"]));
  }
  return { command, options };
}

function exactPath(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid(`${name} must be a non-empty string`);
  }
  return value;
}

function entityId(value, name) {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(value)
  ) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function pointsPerDayValue(value) {
  if (value === undefined) return null;
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,3})?$/.test(value)) {
    throw invalid("points-per-day is invalid");
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > 1000) {
    throw invalid("points-per-day is invalid");
  }
  return number;
}

function outputPath(options, defaultName) {
  const project = exactPath(options.project, "project");
  if (Object.hasOwn(options, "out")) {
    return resolve(process.cwd(), exactPath(options.out, "out"));
  }
  return resolve(project, ".pm", defaultName);
}

function explicitOutputPath(value) {
  return resolve(process.cwd(), exactPath(value, "out"));
}

function regularInputFile(value, name) {
  const path = resolve(process.cwd(), exactPath(value, name));
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    throw invalid(`${name} must be an existing regular file`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw invalid(`${name} must be an existing non-symbolic regular file`);
  }
  return { path, stat };
}

function readWorkCalendar(value) {
  let source;
  try {
    source = readFileSync(exactPath(value, "calendar-file"));
  } catch {
    throw invalid("calendar-file could not be read");
  }
  if (source.byteLength > MAX_CALENDAR_BYTES) {
    throw invalid("calendar-file exceeds 1 MiB");
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(source);
    return JSON.parse(text);
  } catch {
    throw invalid("calendar-file must contain valid UTF-8 JSON");
  }
}

function readRelations(value) {
  if (value === undefined) return { path: null, value: undefined };
  const input = regularInputFile(value, "relations");
  if (input.stat.size > MAX_RELATIONS_BYTES) {
    throw invalid("relations file exceeds 1 MiB");
  }
  let bytes;
  try {
    bytes = readFileSync(input.path);
  } catch {
    throw invalid("relations file could not be read");
  }
  if (bytes.length > MAX_RELATIONS_BYTES) {
    throw invalid("relations file exceeds 1 MiB");
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid("relations file must be UTF-8 JSON");
  }
  try {
    return { path: input.path, value: JSON.parse(text) };
  } catch {
    throw invalid("relations file must contain valid JSON");
  }
}

function canonicalPath(path) {
  let value = path;
  try {
    value = resolve(realpathSync(dirname(path)), basename(path));
  } catch {
    // A later validation reports a missing or unsafe parent.
  }
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function validateErPathSeparation(out, dbFile, relationsFile) {
  const forbidden = new Set(
    [
      dbFile,
      `${dbFile}-wal`,
      `${dbFile}-shm`,
      `${dbFile}-journal`,
    ].map(canonicalPath),
  );
  if (relationsFile !== null) forbidden.add(canonicalPath(relationsFile));
  if (forbidden.has(canonicalPath(out))) {
    throw invalid("out must be separate from database and relation inputs");
  }
}

function statOrNull(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw invalid("output path could not be inspected");
  }
}

function hasGeneratedMarker(path, markerBytes) {
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY);
    const buffer = Buffer.alloc(512);
    const bytes = readSync(descriptor, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytes).includes(markerBytes);
  } catch {
    throw invalid("existing output could not be inspected");
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function validateOutputPath(path, markerBytes) {
  const parent = dirname(path);
  const parentStat = statOrNull(parent);
  if (
    parentStat === null ||
    parentStat.isSymbolicLink() ||
    !parentStat.isDirectory()
  ) {
    throw invalid("output parent must be an existing non-symbolic directory");
  }

  const targetStat = statOrNull(path);
  if (targetStat === null) return;
  if (
    targetStat.isSymbolicLink() ||
    !targetStat.isFile() ||
    targetStat.nlink > 1
  ) {
    throw invalid("output target is unsafe");
  }
  if (!hasGeneratedMarker(path, markerBytes)) {
    throw cliError("OUTPUT_EXISTS", "output exists and was not generated by this tool");
  }
}

// html-cli always replaces the file (restoring 0600); progress-cli opts in to
// skipping an unchanged file so it can report changed:false.
function writeAtomic(path, html, markerBytes, { skipUnchanged = false } = {}) {
  validateOutputPath(path, markerBytes);
  const expected = Buffer.from(html, "utf8");
  if (skipUnchanged && statOrNull(path) !== null && readFileSync(path).equals(expected)) {
    return false;
  }
  const parent = dirname(path);
  const temporary = resolve(
    parent,
    `.${basename(path)}.tmp-${process.pid}-${randomBytes(10).toString("hex")}`,
  );
  let renamed = false;
  try {
    writeFileSync(temporary, html, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    chmodSync(temporary, 0o600);
    validateOutputPath(path, markerBytes);
    if (skipUnchanged && statOrNull(path) !== null && readFileSync(path).equals(expected)) {
      return false;
    }
    renameSync(temporary, path);
    renamed = true;
    return true;
  } catch (error) {
    if (typeof error?.code === "string" && error.code !== "EEXIST") {
      if (["INVALID_ARGUMENT", "OUTPUT_EXISTS"].includes(error.code)) throw error;
    }
    throw invalid("output could not be written atomically");
  } finally {
    if (!renamed && existsSync(temporary)) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // Preserve the original write error.
      }
    }
  }
}

function countNodes(nodes) {
  let count = 0;
  const pending = [...nodes];
  while (pending.length > 0) {
    const node = pending.pop();
    count += 1;
    for (const child of node.children) pending.push(child);
  }
  return count;
}

function leafIds(nodes) {
  const ids = [];
  const pending = [...nodes].reverse();
  while (pending.length > 0) {
    const node = pending.pop();
    if (node.children.length === 0) ids.push(node.id);
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      pending.push(node.children[index]);
    }
  }
  return ids;
}

function historyAtRevision(store, revision) {
  const history = [];
  let after = 0;
  while (after < revision) {
    const page = store.history({ after, limit: 50 });
    if (page.length === 0 || page.some((entry) => entry.revision > revision)) {
      return null;
    }
    history.push(...page);
    after = page.at(-1).revision;
  }
  return history.length === revision ? history : null;
}

function sqliteBusy(error) {
  const primary = Number.isInteger(error?.errcode) ? error.errcode & 0xff : null;
  return (
    primary === 5 ||
    primary === 6 ||
    /database (?:is )?locked|database table is locked/i.test(
      String(error?.message ?? ""),
    )
  );
}

function readStableGanttInputs(store, rootId) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const snapshot = store.snapshot();
    const revision = snapshot.project.revision;
    const scopedProgress =
      rootId === null ? snapshot.progress : store.snapshot({ rootId }).progress;
    if (scopedProgress.revision !== revision) continue;
    const history = historyAtRevision(store, revision);
    if (history === null) continue;
    const workloads = leafIds(snapshot.nodes).map((id) => store.workload(id));
    if (store.info().revision !== revision) continue;
    return { snapshot, scopedProgress, history, workloads };
  }
  throw cliError("BUSY", "project changed while the Gantt snapshot was read");
}

function gitIgnored(path) {
  try {
    const environment = gitEnvironment();
    const parent = dirname(path);
    const rootResult = spawnSync(
      "git",
      [
        "-c",
        "core.fsmonitor=false",
        "-C",
        parent,
        "rev-parse",
        "--show-toplevel",
      ],
      {
        encoding: "utf8",
        env: environment,
        shell: false,
        timeout: 5000,
        windowsHide: true,
      },
    );
    if (rootResult.error || rootResult.status !== 0) return null;
    const root = rootResult.stdout.trim();
    if (root.length === 0) return null;
    // Windows：临时目录常为 8.3 短名（RUNNER~1），git 返回长名；先展开为长名再比较
    const comparable =
      process.platform === "win32"
        ? join(realpathSync.native(dirname(path)), basename(path))
        : path;
    const relativePath = relative(resolve(root), comparable);
    if (
      relativePath === "" ||
      relativePath === ".." ||
      relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
    ) {
      return null;
    }
    const ignored = spawnSync(
      "git",
      [
        "-c",
        "core.fsmonitor=false",
        "-C",
        root,
        "check-ignore",
        "--no-index",
        "-q",
        "--",
        relativePath,
      ],
      {
        encoding: "utf8",
        env: environment,
        shell: false,
        timeout: 5000,
        windowsHide: true,
      },
    );
    return ignored.status === 0;
  } catch {
    return null;
  }
}

const PLAN_CAPTURE = Symbol("plan capture");
const GANTT_CAPTURE = Symbol("gantt capture");

export async function renderPlanPage(
  projectDir,
  { rootId = null, details = true, generatedAt, [PLAN_CAPTURE]: capture } = {},
) {
  exactPath(projectDir, "project");
  if (rootId !== null) entityId(rootId, "root");
  const { prepareSqliteCli } = await import("./sqlite-cli.js");
  prepareSqliteCli();
  const { ProjectStore } = await import("./project-store.js");
  const store = new ProjectStore(projectDir);
  let snapshot;
  try {
    snapshot = store.snapshot({ rootId });
  } finally {
    store.close();
  }
  const html = renderPlanHtml(snapshot, { details, generatedAt });
  if (capture !== undefined) capture.snapshot = snapshot;
  return { html, revision: snapshot.project.revision };
}

export function writePlanPageFile(path, html, options) {
  return writeAtomic(path, html, PLAN_MARKER_BYTES, options);
}

export function writeGanttPageFile(path, html, options) {
  return writeAtomic(path, html, GANTT_MARKER_BYTES, options);
}

export function checkHtmlPageFile(path, html) {
  const parentStat = statOrNull(dirname(path));
  if (parentStat === null) return false;
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw invalid("output parent must be an existing non-symbolic directory");
  }
  const targetStat = statOrNull(path);
  if (targetStat === null) return false;
  if (
    targetStat.isSymbolicLink() ||
    !targetStat.isFile() ||
    targetStat.nlink > 1
  ) {
    throw invalid("output target is unsafe");
  }
  try {
    return readFileSync(path).equals(Buffer.from(html, "utf8"));
  } catch {
    throw invalid("existing output could not be inspected");
  }
}

async function runExport(options) {
  const projectDir = exactPath(options.project, "project");
  const rootId = Object.hasOwn(options, "root")
    ? entityId(options.root, "root")
    : null;
  const details = !options.noDetails;
  const out = outputPath(options, "plan.html");
  const capture = {};
  const { html, revision } = await renderPlanPage(projectDir, {
    rootId,
    details,
    generatedAt: new Date().toISOString(),
    [PLAN_CAPTURE]: capture,
  });
  writePlanPageFile(out, html);
  return {
    out,
    revision,
    nodes: countNodes(capture.snapshot.nodes),
    bytes: Buffer.byteLength(html, "utf8"),
    details,
    gitIgnored: gitIgnored(out),
  };
}

function runRepo(options) {
  const projectDir = exactPath(options.project, "project");
  const out = outputPath(options, "repo.html");
  const snapshot = readRepoSnapshot({
    projectDir,
    ref: options.ref,
    exclude: options.exclude,
    worktree: options.worktree ?? false,
  });
  const html = renderRepoHtml(snapshot, {
    generatedAt: new Date().toISOString(),
  });
  writeAtomic(out, html, REPO_MARKER_BYTES);
  return {
    out,
    commit: snapshot.commit,
    files: snapshot.entries.length,
    excluded: snapshot.excluded,
    worktree: snapshot.changes === null ? null : snapshot.changes.length,
    bytes: Buffer.byteLength(html, "utf8"),
    gitIgnored: gitIgnored(out),
  };
}

export async function renderGanttPage(
  projectDir,
  {
    generatedAt,
    rootId = null,
    pointsPerDay = null,
    timeZone: requestedTimeZone,
    continuous = false,
    calendarFile,
    workCalendar: suppliedWorkCalendar,
    [GANTT_CAPTURE]: capture,
  } = {},
) {
  exactPath(projectDir, "project");
  if (rootId !== null) entityId(rootId, "root");
  if (
    pointsPerDay !== null &&
    (!Number.isFinite(pointsPerDay) || pointsPerDay <= 0 || pointsPerDay > 1000)
  ) {
    throw invalid("points-per-day is invalid");
  }
  const hasCalendarFile = calendarFile !== undefined;
  const hasWorkCalendar = suppliedWorkCalendar !== undefined;
  const custom = hasCalendarFile || hasWorkCalendar;
  const calendar = custom ? "custom" : continuous ? "continuous" : "workweek";
  const hasTimeZone = requestedTimeZone !== undefined;
  if (calendar === "continuous" && hasTimeZone) {
    throw invalid("time-zone cannot be used with continuous");
  }
  if (custom && continuous) {
    throw invalid("calendar-file cannot be used with continuous");
  }
  if (custom && hasTimeZone) {
    throw invalid("calendar-file cannot be used with time-zone");
  }
  const workCalendar = hasCalendarFile
    ? readWorkCalendar(calendarFile)
    : hasWorkCalendar
      ? suppliedWorkCalendar
      : null;
  const timeZone =
    calendar === "workweek"
      ? createWorkCalendar(requestedTimeZone ?? systemTimeZone()).timeZone
      : null;

  const { prepareSqliteCli } = await import("./sqlite-cli.js");
  prepareSqliteCli();
  const { ProjectStore } = await import("./project-store.js");
  let store;
  let inputs;
  try {
    store = new ProjectStore(projectDir);
    inputs = readStableGanttInputs(store, rootId);
  } catch (error) {
    if (sqliteBusy(error)) {
      throw cliError("BUSY", "project database remained busy for more than 5 seconds");
    }
    throw error;
  } finally {
    store?.close();
  }
  let calendarSchedule = null;
  if (calendar === "custom") {
    const { planSchedule } = await import("./schedule.js");
    calendarSchedule = planSchedule(projectDir, {
      rootId: null,
      pointsPerDay,
      generatedAt,
      calendar: "custom",
      workCalendar,
    });
    if (calendarSchedule.revision !== inputs.snapshot.project.revision) {
      throw cliError("BUSY", "project changed between calendar scheduling and Gantt snapshot reads");
    }
  }

  let schedule = buildSchedule({
    snapshot: inputs.snapshot,
    history: inputs.history,
    workloads: inputs.workloads,
    generatedAt,
    calendar,
    ...(calendar === "custom"
      ? { calendarSchedule }
      : { pointsPerDay, ...(timeZone === null ? {} : { timeZone }) }),
  });
  if (rootId !== null) {
    schedule = selectScheduleRoot(schedule, {
      rootId,
      progress: inputs.scopedProgress,
    });
  }
  const html = renderGanttHtml(schedule, { generatedAt });
  if (capture !== undefined) capture.schedule = schedule;
  return { html, revision: schedule.project.revision };
}

async function runGantt(options) {
  const projectDir = exactPath(options.project, "project");
  const rootId = Object.hasOwn(options, "root")
    ? entityId(options.root, "root")
    : null;
  const pointsPerDay = pointsPerDayValue(options["points-per-day"]);
  const out = outputPath(options, "gantt.html");
  const capture = {};
  const { html, revision } = await renderGanttPage(projectDir, {
    generatedAt: new Date().toISOString(),
    rootId,
    pointsPerDay,
    continuous: options.continuous === true,
    ...(Object.hasOwn(options, "time-zone")
      ? { timeZone: options["time-zone"] }
      : {}),
    ...(Object.hasOwn(options, "calendar-file")
      ? { calendarFile: options["calendar-file"] }
      : {}),
    [GANTT_CAPTURE]: capture,
  });
  const { schedule } = capture;
  writeGanttPageFile(out, html);
  return {
    out,
    revision,
    tasks: schedule.summary.tasks,
    estimated: schedule.summary.estimated,
    unscheduled: schedule.summary.unscheduled,
    pointsPerDay: schedule.velocity.pointsPerDay,
    calendar: schedule.calendar,
    timeZone: schedule.timeZone,
    ...(schedule.calendar === "custom"
      ? { calendarDigest: schedule.calendarDigest }
      : {}),
    bytes: Buffer.byteLength(html, "utf8"),
    gitIgnored: gitIgnored(out),
  };
}

async function runEr(options) {
  const dbFile = resolve(process.cwd(), exactPath(options.db, "db"));
  const out = explicitOutputPath(options.out);
  const relations = readRelations(options.relations);
  validateErPathSeparation(out, dbFile, relations.path);

  const { prepareSqliteCli } = await import("./sqlite-cli.js");
  prepareSqliteCli();
  const [{ readErSnapshot }, { renderErHtml }] = await Promise.all([
    import("./er-snapshot.js"),
    import("./er-view.js"),
  ]);
  const snapshot = readErSnapshot({
    dbFile,
    relations: relations.value,
    exclude: options.exclude,
  });
  const html = renderErHtml(snapshot, {
    generatedAt: new Date().toISOString(),
  });
  writeAtomic(out, html, ER_MARKER_BYTES);
  return {
    out,
    tables: snapshot.tables.length,
    foreignKeys: snapshot.foreignKeys.length,
    logicalRelations: snapshot.logicalRelations.length,
    excluded: snapshot.excluded,
    bytes: Buffer.byteLength(html, "utf8"),
    gitIgnored: gitIgnored(out),
  };
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  if (parsed.command === "export") return runExport(parsed.options);
  if (parsed.command === "repo") return runRepo(parsed.options);
  if (parsed.command === "gantt") return runGantt(parsed.options);
  return runEr(parsed.options);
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
