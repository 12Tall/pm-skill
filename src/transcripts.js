import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import os from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";

import { excerpt } from "./redact.js";

const HOSTS = Object.freeze([
  ["claudeCode", "claude-code"],
  ["pi", "pi"],
]);
const CLI_PATHS = ["pm-skill/src/", "pm-skill/scripts/", "pm-skill/hosts/"];

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function absoluteOverride(value, fallback) {
  return typeof value === "string" && isAbsolute(value) ? value : fallback;
}

export function transcriptRoots({ env = process.env, home = os.homedir() } = {}) {
  return {
    claudeCode: absoluteOverride(
      env?.PM_SKILL_CLAUDE_PROJECTS,
      join(home, ".claude", "projects"),
    ),
    pi: absoluteOverride(
      env?.PM_SKILL_PI_SESSIONS,
      join(home, ".pi", "agent", "sessions"),
    ),
  };
}

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function sinceTime(value) {
  if (value === null) return null;
  if (typeof value !== "string" || value.length === 0 || !Number.isFinite(Date.parse(value))) {
    throw invalid("since must be a valid ISO timestamp");
  }
  return Date.parse(value);
}

async function regularDirectory(path) {
  try {
    const stat = await lstat(path);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}

async function sessionFiles(root) {
  if (typeof root !== "string" || !(await regularDirectory(root))) return [];
  let projects;
  try {
    projects = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const files = [];
  for (const project of projects) {
    if (!project.isDirectory() || project.isSymbolicLink()) continue;
    const directory = join(root, project.name);
    if (!(await regularDirectory(directory))) continue;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.endsWith(".jsonl") || !entry.isFile() || entry.isSymbolicLink()) continue;
      files.push(join(directory, entry.name));
    }
  }
  return files.sort();
}

function textParts(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const texts = content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text);
  return texts.length > 0 ? texts.join("\n") : null;
}

function resultText(content) {
  if (typeof content === "string") return content;
  const text = textParts(content);
  return text === null ? content : text;
}

function cliCommand(value) {
  return typeof value === "string" && CLI_PATHS.some((path) => value.includes(path));
}

function claudeCall(part) {
  if (part?.type !== "tool_use" || typeof part.name !== "string") return null;
  if (part.name.startsWith("mcp__pm-skill__")) return { kind: "mcp", input: part.input };
  if (part.name === "Skill" && part.input?.skill === "pm-skill") {
    return { kind: "skill", input: part.input };
  }
  if (part.name === "Bash" && cliCommand(part.input?.command)) {
    return { kind: "cli", input: part.input };
  }
  return null;
}

function piCall(part) {
  if (part?.type !== "toolCall" || typeof part.name !== "string") return null;
  const name = part.name;
  if (name === "read" && /pm-skill[\\/]SKILL\.md$/u.test(part.arguments?.path ?? "")) {
    return { kind: "skill", input: part.arguments };
  }
  if (name === "bash" && cliCommand(part.arguments?.command)) {
    return { kind: "cli", input: part.arguments };
  }
  if (name !== "bash" && name !== "read" && (name.includes("pm-skill") || name.includes("pm_skill"))) {
    return { kind: "mcp", input: part.arguments };
  }
  return null;
}

function createCollector(host, file) {
  const turns = [];
  const callsById = new Map();
  let current = null;
  let lastUserText = null;
  let sessionId = null;
  let project = null;
  let sidechain = false;

  function finishTurn() {
    if (current !== null) turns.push(current);
    current = null;
  }

  function observeUserText(value) {
    if (value === null) return;
    finishTurn();
    lastUserText = excerpt(value, 2048);
  }

  function addCall({ id, kind, tool, input, ts, callSessionId, callProject, callSidechain }) {
    if (current === null) {
      current = {
        host,
        sessionId: callSessionId ?? sessionId,
        file,
        project: callProject ?? project,
        ts: typeof ts === "string" ? ts : null,
        sidechain: host === "claude-code" ? Boolean(callSidechain ?? sidechain) : false,
        userText: lastUserText,
        calls: [],
      };
    }
    const call = {
      kind,
      tool,
      input: excerpt(input, 2048),
      result: null,
      isError: false,
      ts: typeof ts === "string" ? ts : null,
    };
    current.calls.push(call);
    if (typeof id === "string") callsById.set(id, call);
  }

  function addResult(id, content, isError) {
    if (typeof id !== "string") return;
    const call = callsById.get(id);
    if (call === undefined) return;
    call.result = excerpt(resultText(content), 2048);
    call.isError = Boolean(isError);
  }

  function observeClaude(record) {
    // Only user/assistant records may carry turn metadata; others are ignored.
    if (record.type !== "user" && record.type !== "assistant") return;
    if (typeof record.sessionId === "string") sessionId = record.sessionId;
    if (typeof record.cwd === "string") project = record.cwd;
    if (typeof record.isSidechain === "boolean") sidechain = record.isSidechain;

    if (record.type === "user") {
      const content = record.message?.content;
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part?.type === "tool_result") {
            addResult(part.tool_use_id, part.content, part.is_error);
          }
        }
      }
      observeUserText(textParts(content));
      return;
    }
    if (record.type !== "assistant" || !Array.isArray(record.message?.content)) return;
    for (const part of record.message.content) {
      const matched = claudeCall(part);
      if (matched === null) continue;
      addCall({
        id: part.id,
        kind: matched.kind,
        tool: part.name,
        input: matched.input,
        ts: record.timestamp,
        callSessionId: typeof record.sessionId === "string" ? record.sessionId : undefined,
        callProject: typeof record.cwd === "string" ? record.cwd : undefined,
        callSidechain: typeof record.isSidechain === "boolean" ? record.isSidechain : undefined,
      });
    }
  }

  function observePi(record) {
    if (record.type === "session") {
      if (typeof record.id === "string") sessionId = record.id;
      if (typeof record.cwd === "string") project = record.cwd;
      return;
    }
    if (record.type !== "message") return;
    const message = record.message;
    if (message?.role === "user") {
      observeUserText(textParts(message.content));
      return;
    }
    if (message?.role === "toolResult") {
      addResult(message.toolCallId, message.content, message.isError);
      return;
    }
    if (message?.role !== "assistant" || !Array.isArray(message.content)) return;
    for (const part of message.content) {
      const matched = piCall(part);
      if (matched === null) continue;
      addCall({
        id: part.id,
        kind: matched.kind,
        tool: part.name,
        input: matched.input,
        ts: record.timestamp,
      });
    }
  }

  return {
    observe: host === "claude-code" ? observeClaude : observePi,
    finish() {
      finishTurn();
      return turns;
    },
  };
}

async function scanFile(host, file, maxFileBytes, after = null) {
  let stat;
  try {
    stat = await lstat(file);
  } catch {
    return { turns: [], skipped: { file, reason: "unreadable" } };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return { turns: [], skipped: null };
  // Records are never newer than the file's last write, so an older file has no turn since
  // `after`. A future `after` hints at clock skew; then mtime is not trusted.
  if (after !== null && after <= Date.now() && stat.mtimeMs < after) return { turns: [], skipped: null };
  if (stat.size > maxFileBytes) {
    return { turns: [], skipped: { file, reason: "oversized" } };
  }

  const collector = createCollector(host, file);
  let stream;
  try {
    stream = createReadStream(file, { encoding: "utf8" });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of lines) {
      if (line.trim().length === 0) continue;
      try {
        collector.observe(JSON.parse(line));
      } catch {
        // A malformed record must not hide valid records in the same file.
      }
    }
  } catch {
    stream?.destroy();
    return { turns: [], skipped: { file, reason: "unreadable" } };
  }
  return { turns: collector.finish(), skipped: null };
}

export async function scanConversations({
  roots,
  limit = 100,
  since = null,
  maxFileBytes = 50 * 1024 * 1024,
} = {}) {
  if (roots === null || typeof roots !== "object" || Array.isArray(roots)) {
    throw invalid("roots must be an object");
  }
  positiveInteger(limit, "limit");
  positiveInteger(maxFileBytes, "maxFileBytes");
  const after = sinceTime(since);
  const turns = [];
  const skipped = [];

  for (const [key, host] of HOSTS) {
    for (const file of await sessionFiles(roots[key])) {
      const result = await scanFile(host, file, maxFileBytes, after);
      for (const turn of result.turns) turns.push(turn);
      if (result.skipped !== null) skipped.push(result.skipped);
    }
  }

  const inRange = turns
    .filter((turn) => after === null || (Number.isFinite(Date.parse(turn.ts)) && Date.parse(turn.ts) >= after))
    .sort((left, right) => {
      const byTime = (Date.parse(right.ts) || 0) - (Date.parse(left.ts) || 0);
      return byTime || left.file.localeCompare(right.file);
    });
  // total counts every turn in range; turns is the newest `limit` of them.
  const total = inRange.length;
  const filtered = inRange.slice(0, limit);
  return { turns: filtered, skipped, total };
}
