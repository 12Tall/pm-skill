import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  open,
  readFile,
  realpath,
  rename,
  link,
  unlink,
} from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  MANDATORY_BEGIN,
  MANDATORY_END,
  renderMandatoryBlock,
} from "./mandatory-rules.js";
import {
  readProjectRules,
  renderProjectRulesTable,
} from "./project-rules.js";
import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";

const COMMANDS = ["agents-block", "project-block"];
const FILES = new Set(["AGENTS.md", "CLAUDE.md"]);
export const PROJECT_RULES_BEGIN = "<!-- pm-skill:project-rules v1 begin -->";
export const PROJECT_RULES_END = "<!-- pm-skill:project-rules v1 end -->";

function failure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return failure("INVALID_ARGUMENT", message);
}

async function statOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function helpPayload() {
  return {
    usage: "node src/rules-cli.js agents-block --project ROOT [--file AGENTS.md|CLAUDE.md] [--write]",
    commands: {
      "agents-block": "agents-block --project ROOT [--file AGENTS.md|CLAUDE.md] [--write]",
      "project-block": "project-block --project ROOT [--file AGENTS.md|CLAUDE.md] [--write]",
    },
  };
}

function parseBlockOptions(argv) {
  const options = {};
  const seen = new Set();
  const allowed = new Set(["--project", "--file", "--write"]);
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (!allowed.has(option)) {
      throw invalid(unknownOptionMessage(["project", "file", "write"]));
    }
    if (seen.has(option)) throw invalid("duplicate option");
    seen.add(option);
    if (option === "--write") {
      options.write = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    options[option.slice(2)] = value;
    index += 1;
  }
  if (!Object.hasOwn(options, "project")) {
    throw invalid(missingOptionMessage(["project"]));
  }
  if (Object.hasOwn(options, "file") && !FILES.has(options.file)) {
    throw invalid("file must be AGENTS.md or CLAUDE.md");
  }
  return options;
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  if (argv.length === 0) throw invalid("a command is required");
  // 保留agents-block既有错误合同；project-block仍作为显式命令接受。
  if (!COMMANDS.includes(argv[0])) throw invalid(unknownCommandMessage(["agents-block"]));
  return { command: argv[0], options: parseBlockOptions(argv.slice(1)) };
}

function allIndexes(bytes, marker) {
  const indexes = [];
  const needle = Buffer.from(marker);
  let cursor = 0;
  while ((cursor = bytes.indexOf(needle, cursor)) !== -1) {
    indexes.push(cursor);
    cursor += needle.length;
  }
  return indexes;
}

function inspectManagedContent(bytes, block, beginMarker, endMarker, absentStatus) {
  const begins = allIndexes(bytes, beginMarker);
  const ends = allIndexes(bytes, endMarker);
  if (begins.length === 0 && ends.length === 0) return { status: absentStatus };
  if (begins.length !== 1 || ends.length !== 1 || begins[0] > ends[0]) {
    return { status: "conflict" };
  }
  let end = ends[0] + Buffer.byteLength(endMarker);
  // The line break after the end marker belongs to the block, in LF and CRLF files alike.
  if (bytes[end] === 0x0d && bytes[end + 1] === 0x0a) end += 2;
  else if (bytes[end] === 0x0a) end += 1;
  const existing = bytes.subarray(begins[0], end);
  return {
    status: existing.equals(Buffer.from(block)) ? "current" : "stale",
    start: begins[0],
    end,
  };
}

function inspectContent(bytes, block) {
  return inspectManagedContent(bytes, block, MANDATORY_BEGIN, MANDATORY_END, "missing");
}

function inspectProjectContent(bytes, block) {
  const inspected = inspectManagedContent(
    bytes,
    block,
    PROJECT_RULES_BEGIN,
    PROJECT_RULES_END,
    "absent",
  );
  if (block === "" && inspected.status === "current") return { ...inspected, status: "stale" };
  return inspected;
}

function appendBlock(bytes, block) {
  if (bytes.length === 0) return Buffer.from(block);
  const suffix = bytes.subarray(Math.max(0, bytes.length - 2)).toString("utf8");
  const separator = suffix.endsWith("\n\n") ? "" : suffix.endsWith("\n") ? "\n" : "\n\n";
  return Buffer.concat([bytes, Buffer.from(`${separator}${block}`)]);
}

function desiredContent(status, existing, inspected, block) {
  if (status === "absent") return Buffer.from(block);
  if (status === "missing") return appendBlock(existing, block);
  if (status === "stale") {
    return Buffer.concat([
      existing.subarray(0, inspected.start),
      Buffer.from(block),
      existing.subarray(inspected.end),
    ]);
  }
  return existing;
}

function projectRulesBlock(rules) {
  const table = renderProjectRulesTable(rules);
  if (table === "") return "";
  return `${PROJECT_RULES_BEGIN}\n## pm-skill项目规则（本项目已开启，完全暴露）\n\n${table}\n${PROJECT_RULES_END}\n`;
}

function insertProjectBlock(existing, block) {
  const begins = allIndexes(existing, MANDATORY_BEGIN);
  const ends = allIndexes(existing, MANDATORY_END);
  if (begins.length !== 1 || ends.length !== 1 || begins[0] > ends[0]) {
    return appendBlock(existing, block);
  }
  let end = ends[0] + Buffer.byteLength(MANDATORY_END);
  // 结束标记后已有换行时只补一个空行；没有换行时补换行再空一行。
  let separator = "\n\n";
  if (existing[end] === 0x0d && existing[end + 1] === 0x0a) {
    end += 2;
    separator = "\n";
  } else if (existing[end] === 0x0a) {
    end += 1;
    separator = "\n";
  }
  return Buffer.concat([
    existing.subarray(0, end),
    Buffer.from(`${separator}${block}`),
    existing.subarray(end),
  ]);
}

function projectRemovalStart(existing, start) {
  const prefix = existing.subarray(0, start).toString("utf8");
  if (prefix.endsWith(`${MANDATORY_END}\r\n\r\n`)) return start - 2;
  if (prefix.endsWith(`${MANDATORY_END}\n\n`)) return start - 1;
  return start;
}

function desiredProjectContent(existing, targetStat, inspected, block) {
  if (block !== "") {
    if (inspected.status === "absent") {
      return targetStat === null ? Buffer.from(block) : insertProjectBlock(existing, block);
    }
    if (inspected.status === "stale") {
      return Buffer.concat([
        existing.subarray(0, inspected.start),
        Buffer.from(block),
        existing.subarray(inspected.end),
      ]);
    }
  } else if (inspected.status === "stale") {
    const start = projectRemovalStart(existing, inspected.start);
    return Buffer.concat([existing.subarray(0, start), existing.subarray(inspected.end)]);
  }
  return existing;
}

async function writeAtomic(target, content, expectedStat, expectedBytes) {
  // Always stage the full content in a temporary file first, so a failed write never
  // leaves a partial target. An absent target is then published with link(), which is
  // atomic and fails with EEXIST instead of replacing a file that appeared meanwhile.
  const temporary = resolve(`${target}.tmp-${process.pid}-${randomUUID()}`);
  let handle;
  try {
    handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o644);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = null;

    if (expectedStat === null) {
      try {
        await link(temporary, target);
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw failure("CONFLICT", "the target changed before it could be written");
        }
        throw error;
      }
      return;
    }

    await chmod(temporary, expectedStat.mode & 0o777);
    const current = await statOrNull(target);
    let unchanged = current !== null && !current.isSymbolicLink() && current.isFile() &&
      current.dev === expectedStat.dev && current.ino === expectedStat.ino;
    if (unchanged) unchanged = (await readFile(target)).equals(expectedBytes);
    if (!unchanged) throw failure("CONFLICT", "the target changed before it could be written");
    await rename(temporary, target);
  } finally {
    if (handle !== undefined && handle !== null) await handle.close().catch(() => {});
    await unlink(temporary).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
  }
}

export async function agentsBlock({ project, file = "AGENTS.md", write = false } = {}) {
  if (typeof project !== "string" || project.length === 0) {
    throw invalid("project must be an existing non-symbolic directory");
  }
  if (!FILES.has(file)) throw invalid("file must be AGENTS.md or CLAUDE.md");

  const requestedRoot = resolve(process.cwd(), project);
  const requestedStat = await statOrNull(requestedRoot);
  if (requestedStat === null || requestedStat.isSymbolicLink() || !requestedStat.isDirectory()) {
    throw invalid("project must be an existing non-symbolic directory");
  }
  const root = await realpath(requestedRoot);
  const target = resolve(root, file);
  const targetStat = await statOrNull(target);
  if (targetStat !== null && (targetStat.isSymbolicLink() || !targetStat.isFile())) {
    throw invalid(`${file} must be a regular non-symbolic file`);
  }

  const block = renderMandatoryBlock();
  const bytes = Buffer.byteLength(block);
  const sha256 = createHash("sha256").update(block).digest("hex");
  const existing = targetStat === null ? Buffer.alloc(0) : await readFile(target);
  const inspected = targetStat === null ? { status: "absent" } : inspectContent(existing, block);
  const result = {
    project: root,
    path: target,
    status: inspected.status,
    written: false,
    bytes,
    sha256,
    block,
  };

  if (!write || inspected.status === "current") return result;
  if (inspected.status === "conflict") {
    throw failure("CONFLICT", "mandatory block markers are unbalanced or repeated");
  }

  const content = desiredContent(inspected.status, existing, inspected, block);
  await writeAtomic(target, content, targetStat, existing);
  return { ...result, written: true };
}

export async function projectBlock({ project, file = "AGENTS.md", write = false } = {}) {
  if (typeof project !== "string" || project.length === 0) {
    throw invalid("project must be an existing non-symbolic directory");
  }
  if (!FILES.has(file)) throw invalid("file must be AGENTS.md or CLAUDE.md");

  const requestedRoot = resolve(process.cwd(), project);
  const requestedStat = await statOrNull(requestedRoot);
  if (requestedStat === null || requestedStat.isSymbolicLink() || !requestedStat.isDirectory()) {
    throw invalid("project must be an existing non-symbolic directory");
  }
  const root = await realpath(requestedRoot);
  const target = resolve(root, file);
  const targetStat = await statOrNull(target);
  if (targetStat !== null && (targetStat.isSymbolicLink() || !targetStat.isFile())) {
    throw invalid(`${file} must be a regular non-symbolic file`);
  }

  const read = readProjectRules(root);
  if (read.status === "unreadable") {
    throw failure("INVALID_STATE", `project rules are unreadable: ${read.reason}`);
  }
  const enabled = read.rules.filter(({ state }) => state === "on");
  const block = projectRulesBlock(enabled);
  const bytes = Buffer.byteLength(block);
  const sha256 = createHash("sha256").update(block).digest("hex");
  const existing = targetStat === null ? Buffer.alloc(0) : await readFile(target);
  const inspected = inspectProjectContent(existing, block);
  const status = block === "" && inspected.status === "absent" ? "current" : inspected.status;
  const result = {
    project: root,
    path: target,
    status,
    written: false,
    bytes,
    sha256,
    block,
    rules: enabled.map(({ id }) => id),
  };

  if (!write || status === "current") return result;
  if (status === "conflict") {
    throw failure("CONFLICT", "project rules block markers are unbalanced or repeated");
  }

  const content = desiredProjectContent(existing, targetStat, inspected, block);
  await writeAtomic(target, content, targetStat, existing);
  return { ...result, written: true };
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  const options = {
    project: parsed.options.project,
    file: parsed.options.file ?? "AGENTS.md",
    write: parsed.options.write ?? false,
  };
  return parsed.command === "project-block" ? projectBlock(options) : agentsBlock(options);
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message = typeof error?.message === "string" && error.message.length > 0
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
