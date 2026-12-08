import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCheckpoint, validateCheckpoint } from "./compaction-policy.js";

const COMMAND_TIMEOUT_MS = 5_000;
const MAX_COMMAND_BUFFER = 2 * 1024 * 1024;
const MAX_CHECKPOINT_BYTES = 3 * 1024 * 1024;
const PROJECT_CLI = fileURLToPath(new URL("./project-cli.js", import.meta.url));

function execute(command, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        cwd,
        encoding: "utf8",
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: MAX_COMMAND_BUFFER,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        if (typeof error.code === "number" && !error.killed && error.signal == null) {
          resolve({ code: error.code, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        const failure = new Error("subprocess failed");
        failure.code = error.code;
        reject(failure);
      },
    );
  });
}

async function runGit(cwd, args) {
  return execute("git", args, cwd);
}

async function isGitRepository(cwd) {
  const result = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  return result.code === 0 && result.stdout.trim() === "true";
}

async function requireIgnoredMetadata(cwd) {
  if (!(await isGitRepository(cwd))) return;
  const result = await runGit(cwd, ["check-ignore", "-q", "--", ".pm/"]);
  if (result.code !== 0) {
    throw new Error(".pm/ is not ignored by Git");
  }
}

async function lstatOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function requireDirectory(stat, label) {
  if (!stat?.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a real directory`);
  }
}

function requireRegularFile(stat, label) {
  if (!stat?.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a real file`);
  }
}

async function ensureCheckpointDirectory(cwd) {
  await requireIgnoredMetadata(cwd);

  const metadataPath = join(cwd, ".pm");
  let metadataStat = await lstatOrNull(metadataPath);
  if (metadataStat === null) {
    await mkdir(metadataPath, { mode: 0o700 });
    metadataStat = await lstat(metadataPath);
  }
  requireDirectory(metadataStat, ".pm");

  const checkpointDirectory = join(metadataPath, "checkpoints");
  let checkpointStat = await lstatOrNull(checkpointDirectory);
  if (checkpointStat === null) {
    await mkdir(checkpointDirectory, { mode: 0o700 });
    checkpointStat = await lstat(checkpointDirectory);
  }
  requireDirectory(checkpointStat, ".pm/checkpoints");
  await chmod(checkpointDirectory, 0o700);
  return checkpointDirectory;
}

async function checkpointDirectoryForRead(cwd) {
  const metadataPath = join(cwd, ".pm");
  const metadataStat = await lstatOrNull(metadataPath);
  if (metadataStat === null) return null;
  requireDirectory(metadataStat, ".pm");

  const checkpointDirectory = join(metadataPath, "checkpoints");
  const checkpointStat = await lstatOrNull(checkpointDirectory);
  if (checkpointStat === null) return null;
  requireDirectory(checkpointStat, ".pm/checkpoints");
  return checkpointDirectory;
}

async function readCheckpointFile(path) {
  const stat = await lstat(path);
  requireRegularFile(stat, "checkpoint");
  if (stat.size > MAX_CHECKPOINT_BYTES) throw new Error("checkpoint is too large");
  const text = await readFile(path, "utf8");
  return validateCheckpoint(JSON.parse(text));
}

async function writeCheckpointFile(directory, checkpoint) {
  const target = join(directory, `${checkpoint.sessionId}.json`);
  const existing = await lstatOrNull(target);
  if (existing !== null) requireRegularFile(existing, "checkpoint");

  const temporary = join(
    directory,
    `.${checkpoint.sessionId}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(checkpoint, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, target);
    await chmod(target, 0o600);

    const verified = await readCheckpointFile(target);
    if (JSON.stringify(verified) !== JSON.stringify(checkpoint)) {
      throw new Error("checkpoint verification failed");
    }
    return target;
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
  }
}

function parseStatusPaths(output) {
  const records = output.split("\0");
  const paths = [];
  const seen = new Set();
  const add = (path) => {
    if (!path || seen.has(path) || paths.length >= 200) return;
    seen.add(path);
    paths.push(path);
  };

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record) continue;
    if (record.length < 4 || record[2] !== " ") throw new Error("git status is invalid");
    const status = record.slice(0, 2);
    add(record.slice(3));
    if (status.includes("R") || status.includes("C")) {
      index += 1;
      add(records[index]);
    }
  }
  return paths;
}

async function collectGit(cwd) {
  try {
    if (!(await isGitRepository(cwd))) return null;
    const branch = await runGit(cwd, ["branch", "--show-current"]);
    const head = await runGit(cwd, ["rev-parse", "HEAD"]);
    const status = await runGit(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    if (branch.code !== 0 || head.code !== 0 || status.code !== 0) return null;
    return {
      branch: branch.stdout.trim() || null,
      head: head.stdout.trim() || null,
      changedFiles: parseStatusPaths(status.stdout),
    };
  } catch {
    return null;
  }
}

async function collectPlan(cwd) {
  try {
    const database = join(cwd, ".pm", "project.sqlite");
    const stat = await lstatOrNull(database);
    if (stat === null || !stat.isFile() || stat.isSymbolicLink()) return null;
    const result = await execute(
      process.execPath,
      [PROJECT_CLI, "brief", "--project", cwd],
      cwd,
    );
    if (result.code !== 0) return null;
    const value = JSON.parse(result.stdout);
    return value !== null && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function truncate(value, limit) {
  if (typeof value !== "string") return null;
  return value.slice(0, limit);
}

export async function saveSessionCheckpoint({
  cwd,
  sessionId,
  sessionFile,
  compactions,
  reason,
  usage,
  summary,
  lastUserMessage,
}) {
  const [git, plan] = await Promise.all([collectGit(cwd), collectPlan(cwd)]);
  const checkpoint = createCheckpoint({
    sessionId,
    sessionFile,
    createdAt: new Date().toISOString(),
    compactions,
    reason,
    usage,
    summary: truncate(summary, 32_000),
    lastUserMessage: truncate(lastUserMessage, 4_000),
    git,
    plan,
  });
  const directory = await ensureCheckpointDirectory(cwd);
  const path = await writeCheckpointFile(directory, checkpoint);
  return { checkpoint, path };
}

export async function readSessionCheckpoint(cwd, sessionId) {
  if (
    typeof sessionId !== "string" ||
    !/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,198}[A-Za-z0-9])?$/.test(sessionId)
  ) {
    throw new Error("sessionId is invalid");
  }
  const directory = await checkpointDirectoryForRead(cwd);
  if (directory === null) return null;

  const path = join(directory, `${sessionId}.json`);
  const stat = await lstatOrNull(path);
  if (stat === null) return null;
  requireRegularFile(stat, "checkpoint");
  const checkpoint = await readCheckpointFile(path);
  if (checkpoint.sessionId !== sessionId) return null;
  return { checkpoint, path };
}

export async function latestSessionCheckpoint(cwd, currentSessionId) {
  const directory = await checkpointDirectoryForRead(cwd);
  if (directory === null) return null;

  const names = await readdir(directory);
  let latest = null;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const path = join(directory, name);
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) throw new Error("checkpoint symlinks are not allowed");
    if (!stat.isFile()) continue;

    let checkpoint;
    try {
      checkpoint = await readCheckpointFile(path);
    } catch (error) {
      if (error?.message?.includes("symlink")) throw error;
      continue;
    }
    if (basename(name, ".json") !== checkpoint.sessionId) continue;
    if (checkpoint.sessionId === currentSessionId) continue;
    if (
      latest === null ||
      checkpoint.createdAt > latest.checkpoint.createdAt ||
      (checkpoint.createdAt === latest.checkpoint.createdAt && path > latest.path)
    ) {
      latest = { checkpoint, path };
    }
  }
  return latest;
}
