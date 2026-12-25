#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createStagedProposal } from "./pmp-store.js";
import { isMainModule } from "./is-main.js";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const CLI_PATH = fileURLToPath(new URL("./pmp-cli.js", import.meta.url));
const HOSTS = new Set(["codex", "antigravity", "claude-code"]);

function messageFor(host, message, busy = "unknown") {
  if (host === "antigravity") return { decision: "deny", reason: message };
  if (host === "claude-code") return { text: message };
  if (busy === "idle") return { decision: "block", reason: message };
  return {
    systemMessage: message,
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: "该提示已由 /pmp 钩子旁路处理。不要执行原文，不要调用 pmp 技能，也不要提及它；原任务照旧。",
    },
  };
}

function usage(host) {
  return host === "codex" ? "用法：$pmp <需求内容>" : "用法：/pmp <需求内容>";
}

function matchedPrompt(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match = /^(?:\/pmp|\$pmp)(?:\s+([\s\S]*))?$/u.exec(trimmed);
  if (!match) return null;
  return (match[1] ?? "").trim();
}

async function regularFile(path) {
  try {
    const stat = await lstat(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

async function findProject(cwd) {
  if (typeof cwd !== "string" || cwd.trim().length === 0) return null;
  let current;
  try {
    current = await realpath(resolve(cwd));
  } catch {
    return null;
  }
  while (true) {
    if (await regularFile(join(current, ".pm", "project.sqlite"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function resolveProject(project, cwd) {
  if (typeof project !== "string") return findProject(cwd);
  try {
    const root = await realpath(resolve(project));
    return await regularFile(join(root, ".pm", "project.sqlite")) ? root : null;
  } catch {
    return null;
  }
}

async function atomicTurnWrite(path, value) {
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    await handle.writeFile(value, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, path);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
  }
}

async function claimDuplicateGuard(projectRoot, host, input, text) {
  if (typeof input?.session_id !== "string" || input.session_id.length === 0) {
    return { duplicate: false, release: async () => {} };
  }
  const turn = typeof input.turn_id === "string" ? input.turn_id : "";
  const hash = createHash("sha256")
    .update(host).update("\0")
    .update(input.session_id).update("\0")
    .update(turn).update("\0")
    .update(text)
    .digest("hex");
  const directory = join(projectRoot, ".pm", "pmp-turns");
  const prefix = `capture-${hash}-`;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const duplicate = { duplicate: true, release: async () => {} };
  // 占位按编号递增，只独占创建、从不移走有效占位，因此并发时没有空窗。
  // 以文件时间判断新旧：另一进程刚建好、还没写完的占位同样有效。
  const numbers = (await readdir(directory))
    .filter((name) => name.startsWith(prefix))
    .map((name) => Number(name.slice(prefix.length)))
    .filter(Number.isSafeInteger)
    .sort((left, right) => left - right);
  const latest = numbers.at(-1) ?? 0;
  if (numbers.length > 0) {
    try {
      const { mtimeMs } = await lstat(join(directory, `${prefix}${latest}`));
      if (Date.now() - mtimeMs <= 10_000) return duplicate;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  const path = join(directory, `${prefix}${latest + 1}`);
  try {
    await (await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)).close();
  } catch (error) {
    if (error?.code === "EEXIST") return duplicate;
    throw error;
  }
  for (const number of numbers) {
    await rm(join(directory, `${prefix}${number}`), { force: true }).catch(() => {});
  }
  return { duplicate: false, release: async () => { await rm(path, { force: true }); } };
}

async function recordCodexTurn(projectRoot, input) {
  if (
    typeof input?.session_id !== "string" || input.session_id.length === 0 ||
    typeof input?.turn_id !== "string" || input.turn_id.length === 0
  ) return "unknown";
  try {
    const directory = join(projectRoot, ".pm", "pmp-turns");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, createHash("sha256").update(input.session_id).digest("hex"));
    let previous = null;
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink()) return "unknown";
      previous = await readFile(path, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") return "unknown";
    }
    await atomicTurnWrite(path, input.turn_id);
    if (previous === null) return "unknown";
    return previous === input.turn_id ? "busy" : "idle";
  } catch {
    return "unknown";
  }
}

function sourceFor(host) {
  if (host === "codex") return "direct:user:pmp:codex";
  if (host === "antigravity") return "direct:user:pmp:agy";
  return "direct:user:pmp:claude";
}

async function defaultCapture(projectRoot, { text, source, actor }) {
  const proposal = createStagedProposal(projectRoot, { text, source, actor });
  const child = spawn(
    process.execPath,
    [CLI_PATH, "analyze", "--project", projectRoot, "--id", proposal.id],
    {
      cwd: projectRoot,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    },
  );
  child.unref();
  return proposal;
}

export async function submit(input, { host, project, capture = defaultCapture } = {}) {
  if (!HOSTS.has(host)) return null;
  const projectRoot = await resolveProject(project, input?.cwd);
  const busy = host === "codex" && projectRoot
    ? await recordCodexTurn(projectRoot, input)
    : "unknown";
  const text = matchedPrompt(input?.prompt);
  if (text === null) return null;
  if (text.length === 0) return messageFor(host, usage(host), busy);
  if (!projectRoot) {
    return messageFor(host, "当前目录尚未建档，请先初始化 pm-skill 项目", busy);
  }
  let guard;
  try {
    guard = await claimDuplicateGuard(projectRoot, host, input, text);
    if (guard.duplicate) return messageFor(host, "已由另一钩子录入", busy);
    const proposal = await capture(projectRoot, {
      text,
      source: sourceFor(host),
      actor: `pmp-${host}`,
    });
    if (!proposal?.id) throw new Error("未返回提案编号");
    return messageFor(host, `已旁路录入 ${proposal.id}，后台整理待办中`, busy);
  } catch (error) {
    await guard?.release();
    const reason = typeof error?.message === "string" && error.message.length > 0
      ? error.message
      : "未知错误";
    return messageFor(host, `旁路录入失败：${reason}\n原话：${text}`, busy);
  }
}

function parseArguments(argv) {
  let host;
  let project;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token !== "--host" && token !== "--project") throw new Error("参数无效");
    const value = argv[index + 1];
    if (typeof value !== "string" || value.length === 0) throw new Error("参数缺少值");
    if (token === "--host") host = value;
    else project = value;
    index += 1;
  }
  if (!HOSTS.has(host)) throw new Error("--host 必须是 codex、antigravity 或 claude-code");
  return { host, project };
}

async function main() {
  let host = "claude-code";
  try {
    const options = parseArguments(process.argv.slice(2));
    host = options.host;
    let raw = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) raw += chunk;
    const input = { cwd: process.cwd(), ...JSON.parse(raw) };
    const output = await submit(input, options);
    if (output !== null) process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    const reason = typeof error?.message === "string" ? error.message : "输入无效";
    const output = messageFor(host, `旁路录入失败：${reason}\n原话：无法读取，请从宿主重试`, "unknown");
    process.stdout.write(`${JSON.stringify(output)}\n`);
  }
}

if (isMainModule(import.meta.url)) {
  await main();
}
