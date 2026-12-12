import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCheckpoint, validateCheckpoint } from "./compaction-policy.js";
import { DOCUMENT_MAX_BODY_BYTES } from "./document-store.js";
import { ensurePrivateDirectoryTree, stateRoot } from "./state-dir.js";
import { prepareSqliteCli } from "./sqlite-cli.js";

const COMMAND_TIMEOUT_MS = 5_000;
const MAX_COMMAND_BUFFER = 2 * 1024 * 1024;
const MAX_CHECKPOINT_BYTES = 3 * 1024 * 1024;
const MAX_DB_ATTEMPTS = 4;
const PROJECT_CLI = fileURLToPath(new URL("./project-cli.js", import.meta.url));
const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,198}[A-Za-z0-9])?$/;
const DIRECT_DOCUMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;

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
  if (result.code !== 0) throw new Error(".pm/ is not ignored by Git");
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

function requireSessionId(sessionId) {
  if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error("sessionId is invalid");
  }
}

async function projectDatabasePath(cwd) {
  const metadataPath = join(cwd, ".pm");
  const metadataStat = await lstatOrNull(metadataPath);
  if (metadataStat === null) return null;
  requireDirectory(metadataStat, ".pm");

  const dbPath = join(metadataPath, "project.sqlite");
  const dbStat = await lstatOrNull(dbPath);
  if (dbStat === null) return null;
  requireRegularFile(dbStat, ".pm/project.sqlite");
  return dbPath;
}

async function legacyCheckpointDirectory(cwd) {
  const metadataPath = join(cwd, ".pm");
  const metadataStat = await lstatOrNull(metadataPath);
  if (metadataStat === null) return null;
  requireDirectory(metadataStat, ".pm");

  const directory = join(metadataPath, "checkpoints");
  const stat = await lstatOrNull(directory);
  if (stat === null) return null;
  requireDirectory(stat, ".pm/checkpoints");
  return directory;
}

async function stateCheckpointDirectory(cwd, { create = false } = {}) {
  const canonical = await realpath(cwd);
  const cwdHash = createHash("sha256").update(canonical).digest("hex").slice(0, 32);
  const directory = join(stateRoot(), "checkpoints", cwdHash);
  if (create) {
    ensurePrivateDirectoryTree(directory);
    return directory;
  }
  const stat = await lstatOrNull(directory);
  if (stat === null) return null;
  requireDirectory(stat, "checkpoint state directory");
  return directory;
}

async function readCheckpointFile(path) {
  const stat = await lstat(path);
  requireRegularFile(stat, "checkpoint");
  if (stat.size > MAX_CHECKPOINT_BYTES) throw new Error("checkpoint is too large");
  return validateCheckpoint(JSON.parse(await readFile(path, "utf8")));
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
    if ((await projectDatabasePath(cwd)) === null) return null;
    const result = await execute(process.execPath, [PROJECT_CLI, "brief", "--project", cwd], cwd);
    if (result.code !== 0) return null;
    const value = JSON.parse(result.stdout);
    return value !== null && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function truncateUnits(value, limit) {
  if (typeof value !== "string") return null;
  return value.slice(0, limit);
}

function codePoints(value) {
  return Array.from(String(value));
}

function truncateCell(value, limit = 120) {
  const normalized = String(value).replaceAll("\n", " ").replaceAll("\r", " ").replaceAll("|", "\\|");
  const points = codePoints(normalized);
  return points.length <= limit ? normalized : `${points.slice(0, limit - 1).join("")}…`;
}

function checkpointDocumentId(sessionId) {
  const direct = `checkpoint:${sessionId}`;
  if (DIRECT_DOCUMENT_ID_PATTERN.test(direct)) return direct;
  return `checkpoint:h${createHash("sha256").update(sessionId).digest("hex")}`;
}

function branchText(git) {
  if (!git?.branch) return "无Git";
  return `${git.branch}@${git.head ? git.head.slice(0, 7) : "—"}`;
}

function planText(plan) {
  if (!plan || typeof plan !== "object") return "—";
  const revision = plan.project?.revision;
  const active = Array.isArray(plan.nodes)
    ? plan.nodes
        .filter((node) => node?.state === "in_progress")
        .slice(0, 3)
        .map((node) => `${node.id} ${node.title}`)
    : [];
  if (!Number.isSafeInteger(revision) && active.length === 0) return "—";
  return `revision ${Number.isSafeInteger(revision) ? revision : "?"}；进行中：${active.length > 0 ? active.join("、") : "—"}`;
}

function summaryRows(checkpoint, realPlan) {
  const files = checkpoint.git?.changedFiles ?? [];
  const question = realPlan?.nextQuestion;
  return [
    ["时间", checkpoint.createdAt],
    ["会话", checkpoint.sessionId],
    ["压缩", `第${checkpoint.compactions ?? "?"}次；${checkpoint.reason}`],
    ["用量", checkpoint.usage === null ? "—" : JSON.stringify(checkpoint.usage)],
    ["分支", branchText(checkpoint.git)],
    ["改动文件", `${files.length}；${files.slice(0, 5).join("、")}`],
    ["计划", planText(realPlan)],
    ["待答问题", question ? `${question.id} ${question.text}` : "无"],
    ["最后用户消息", checkpoint.lastUserMessage === null ? "—" : codePoints(checkpoint.lastUserMessage).slice(0, 100).join("")],
  ];
}

function documentTitle(checkpoint) {
  const branch = checkpoint.git?.branch ?? "无Git";
  const head = checkpoint.git?.head ? checkpoint.git.head.slice(0, 7) : "—";
  return truncateCell(`现场 · 第${checkpoint.compactions ?? "?"}次压缩 · ${branch}@${head}`);
}

function documentBody(checkpoint, realPlan) {
  const table = [
    "| 项 | 值 |",
    "| --- | --- |",
    ...summaryRows(checkpoint, realPlan).map(
      ([item, value]) => `| ${truncateCell(item)} | ${truncateCell(value)} |`,
    ),
  ];
  return [
    "## 摘要",
    "",
    ...table,
    "",
    "## 会话摘要",
    "",
    checkpoint.summary ?? "—",
    "",
    "## 数据",
    "",
    "```json",
    JSON.stringify(checkpoint, null, 2),
    "```",
  ].join("\n");
}

function fitDatabaseDocument(checkpoint) {
  const realPlan = checkpoint.plan;
  let stored = checkpoint;
  let body = documentBody(stored, realPlan);
  if (Buffer.byteLength(body, "utf8") > DOCUMENT_MAX_BODY_BYTES) {
    stored = validateCheckpoint({ ...stored, plan: null });
    body = documentBody(stored, realPlan);
  }
  if (Buffer.byteLength(body, "utf8") > DOCUMENT_MAX_BODY_BYTES) {
    let low = 0;
    let high = codePoints(stored.summary ?? "").length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      const candidate = validateCheckpoint({
        ...stored,
        summary: stored.summary === null ? null : codePoints(stored.summary).slice(0, middle).join(""),
      });
      if (Buffer.byteLength(documentBody(candidate, realPlan), "utf8") <= DOCUMENT_MAX_BODY_BYTES) low = middle;
      else high = middle - 1;
    }
    stored = validateCheckpoint({
      ...stored,
      summary: stored.summary === null ? null : codePoints(stored.summary).slice(0, low).join(""),
    });
    body = documentBody(stored, realPlan);
  }
  if (Buffer.byteLength(body, "utf8") > DOCUMENT_MAX_BODY_BYTES) {
    throw new Error("checkpoint document is too large");
  }
  return { checkpoint: stored, title: documentTitle(stored), body };
}

function parseDatabaseCheckpoint(body) {
  if (typeof body !== "string") throw new Error("checkpoint document is invalid");
  const marker = "\n## 数据\n\n```json\n";
  const start = body.lastIndexOf(marker);
  if (start < 0 || !body.endsWith("\n```")) throw new Error("checkpoint document is invalid");
  const json = body.slice(start + marker.length, -4);
  return validateCheckpoint(JSON.parse(json));
}

function retryableDatabaseError(error) {
  return (
    error?.code === "STALE_REVISION" ||
    error?.code === "CONFLICT" ||
    error?.code === "SQLITE_BUSY" ||
    error?.code === "SQLITE_LOCKED" ||
    /database (?:is )?(?:busy|locked)/iu.test(error?.message ?? "")
  );
}

async function withProjectStore(cwd, callback) {
  prepareSqliteCli();
  const { ProjectStore } = await import("./project-store.js");
  const store = new ProjectStore(cwd);
  try {
    return await callback(store);
  } finally {
    store.close();
  }
}

function readDocumentOrNull(store, id) {
  try {
    return store.readDocument(id);
  } catch (error) {
    if (error?.code === "NOT_FOUND") return null;
    throw error;
  }
}

async function saveDatabaseCheckpoint(cwd, dbPath, checkpoint) {
  const documentId = checkpointDocumentId(checkpoint.sessionId);
  const fitted = fitDatabaseDocument(checkpoint);
  let lastError;
  for (let attempt = 0; attempt < MAX_DB_ATTEMPTS; attempt += 1) {
    try {
      await withProjectStore(cwd, async (store) => {
        // Read the revision first: any write after this point (including a
        // concurrent save of the same document) makes apply fail with
        // STALE_REVISION, which is retried with a fresh existence check.
        const expectedRevision = store.info().revision;
        const existing = readDocumentOrNull(store, documentId);
        const change = existing === null
          ? {
              op: "doc.add",
              id: documentId,
              kind: "checkpoint",
              title: fitted.title,
              body: fitted.body,
            }
          : {
              op: "doc.update",
              id: documentId,
              patch: { title: fitted.title, body: fitted.body },
            };
        const { validateBatch } = await import("./project-validation.js");
        store.apply(validateBatch({
          expectedRevision,
          actor: "compaction-guard",
          reason: "保存压缩现场",
          changes: [change],
        }));
      });
      return {
        checkpoint: fitted.checkpoint,
        path: `${dbPath}#${documentId}`,
        location: "db",
      };
    } catch (error) {
      lastError = error;
      if (!retryableDatabaseError(error) || attempt === MAX_DB_ATTEMPTS - 1) throw error;
    }
  }
  throw lastError;
}

async function readDatabaseCheckpoint(cwd, dbPath, sessionId) {
  const id = checkpointDocumentId(sessionId);
  try {
    return await withProjectStore(cwd, async (store) => {
      const found = readDocumentOrNull(store, id);
      if (found === null || found.document.kind !== "checkpoint") return null;
      const checkpoint = parseDatabaseCheckpoint(found.document.body);
      if (checkpoint.sessionId !== sessionId) return null;
      return { checkpoint, path: `${dbPath}#${id}`, location: "db" };
    });
  } catch (error) {
    if (error?.code === "NOT_FOUND") return null;
    throw error;
  }
}

async function readCheckpointAt(directory, sessionId, location) {
  if (directory === null) return null;
  const path = join(directory, `${sessionId}.json`);
  const stat = await lstatOrNull(path);
  if (stat === null) return null;
  const checkpoint = await readCheckpointFile(path);
  if (checkpoint.sessionId !== sessionId) return null;
  return { checkpoint, path, location };
}

async function databaseCheckpoints(cwd, dbPath) {
  return withProjectStore(cwd, async (store) => {
    const documents = store.listDocuments({ kind: "checkpoint" });
    const results = [];
    for (const item of documents.items) {
      try {
        const found = store.readDocument(item.id);
        const checkpoint = parseDatabaseCheckpoint(found.document.body);
        results.push({
          checkpoint,
          path: `${dbPath}#${item.id}`,
          location: "db",
        });
      } catch {
        // Invalid checkpoint documents are ignored.
      }
    }
    return results;
  });
}

async function fileCheckpoints(directory, location) {
  if (directory === null) return [];
  const names = await readdir(directory);
  const results = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const path = join(directory, name);
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) throw new Error("checkpoint symlinks are not allowed");
    if (!stat.isFile()) continue;
    try {
      const checkpoint = await readCheckpointFile(path);
      if (basename(name, ".json") !== checkpoint.sessionId) continue;
      results.push({ checkpoint, path, location });
    } catch (error) {
      if (error?.message?.includes("symlink")) throw error;
    }
  }
  return results;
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
  requireSessionId(sessionId);
  await requireIgnoredMetadata(cwd);
  const dbPath = await projectDatabasePath(cwd);
  const [git, plan] = await Promise.all([collectGit(cwd), collectPlan(cwd)]);
  const checkpoint = createCheckpoint({
    sessionId,
    sessionFile,
    createdAt: new Date().toISOString(),
    compactions,
    reason,
    usage,
    summary: truncateUnits(summary, 32_000),
    lastUserMessage: truncateUnits(lastUserMessage, 4_000),
    git,
    plan,
  });

  if (dbPath !== null) return saveDatabaseCheckpoint(cwd, dbPath, checkpoint);
  const directory = await stateCheckpointDirectory(cwd, { create: true });
  const path = await writeCheckpointFile(directory, checkpoint);
  return { checkpoint, path, location: "state" };
}

export async function readSessionCheckpoint(cwd, sessionId) {
  requireSessionId(sessionId);
  const dbPath = await projectDatabasePath(cwd);
  if (dbPath !== null) {
    try {
      const found = await readDatabaseCheckpoint(cwd, dbPath, sessionId);
      if (found !== null) return found;
    } catch {
      // Invalid database checkpoint documents fall through to file sources.
    }
  }

  try {
    const state = await readCheckpointAt(
      await stateCheckpointDirectory(cwd),
      sessionId,
      "state",
    );
    if (state !== null) return state;
  } catch (error) {
    if (error?.message?.includes("symlink")) throw error;
  }
  return readCheckpointAt(await legacyCheckpointDirectory(cwd), sessionId, "legacy");
}

export async function latestSessionCheckpoint(cwd, currentSessionId) {
  if (currentSessionId !== null) requireSessionId(currentSessionId);
  const candidates = [];
  const dbPath = await projectDatabasePath(cwd);
  if (dbPath !== null) {
    try {
      candidates.push(...await databaseCheckpoints(cwd, dbPath));
    } catch {
      // Invalid database checkpoint storage does not hide file fallbacks.
    }
  }
  try {
    candidates.push(...await fileCheckpoints(await stateCheckpointDirectory(cwd), "state"));
  } catch (error) {
    if (error?.message?.includes("symlink")) throw error;
  }
  candidates.push(...await fileCheckpoints(await legacyCheckpointDirectory(cwd), "legacy"));

  let latest = null;
  for (const candidate of candidates) {
    if (candidate.checkpoint.sessionId === currentSessionId) continue;
    if (
      latest === null ||
      candidate.checkpoint.createdAt > latest.checkpoint.createdAt ||
      (candidate.checkpoint.createdAt === latest.checkpoint.createdAt && candidate.path > latest.path)
    ) {
      latest = candidate;
    }
  }
  return latest;
}
