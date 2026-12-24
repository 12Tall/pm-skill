import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync,
  rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import test from "node:test";

import registerPmpExtension from "../hosts/pi/pmp-extension.js";
import { setupProject } from "../hosts/pi/project-setup.js";
import { listStagedProposals } from "../src/pmp-store.js";
import { ProjectStore } from "../src/project-store.js";

const ROOT = realpathSync(resolve(import.meta.dirname, ".."));
const PMP_EXTENSION = realpathSync(join(ROOT, "hosts/pi/pmp-extension.js"));
const GUARD_EXTENSION = realpathSync(join(ROOT, "hosts/pi/compaction-guard.js"));
const PI = process.env.PI_TEST_COMMAND || "pi";
// CI 直接用兼容的 Node 启动 pi 包入口，避免依赖 Windows 的 .cmd 包装器。
const PI_ARGS = process.env.PI_TEST_ENTRY ? [process.env.PI_TEST_ENTRY] : [];

function temporary(t, prefix = "pmp-pi-", base = tmpdir()) {
  const path = realpathSync(mkdtempSync(join(base, prefix)));
  t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 5 }));
  return path;
}

function project(t, { entry = false, initialized = false, nearRepo = false } = {}) {
  const path = temporary(t, nearRepo ? ".pmp-pi-project-" : "pmp-pi-project-", nearRepo ? dirname(ROOT) : tmpdir());
  if (entry) {
    for (const directory of [".pi/extensions", "hosts/pi"]) mkdirSync(join(path, directory), { recursive: true });
    cpSync(join(ROOT, ".pi/extensions/pmp.js"), join(path, ".pi/extensions/pmp.js"));
    cpSync(PMP_EXTENSION, join(path, "hosts/pi/pmp-extension.js"));
    cpSync(join(ROOT, "src"), join(path, "src"), { recursive: true });
    cpSync(join(ROOT, "package.json"), join(path, "package.json"));
  }
  if (initialized) ProjectStore.initialize(path, { name: "合成测试", objective: "离线验证 /pmp" });
  return path;
}

function isolatedEnv(home, agent, sessions) {
  const env = {};
  for (const name of ["PATH", "Path", "PATHEXT", "SystemRoot", "WINDIR", "ComSpec", "LANG", "LC_ALL", "TMP", "TEMP", "TMPDIR"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return {
    ...env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"),
    PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: sessions,
  };
}

function rpc(t, cwd, request) {
  const home = temporary(t, "pmp-pi-home-");
  const agent = temporary(t, "pmp-pi-agent-");
  const sessions = temporary(t, "pmp-pi-sessions-");
  const payload = { id: "test", ...request };
  const result = spawnSync(PI, [
    ...PI_ARGS,
    "--mode", "rpc", "--no-session", "--offline", "--approve", "--no-mcp",
    "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
    "--no-tools", "--agent-dir", agent, "--session-dir", sessions,
  ], {
    cwd, env: isolatedEnv(home, agent, sessions), encoding: "utf8", windowsHide: true,
    input: `${JSON.stringify(payload)}\n`, timeout: 15_000, maxBuffer: 5 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const records = result.stdout.split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
  const response = records.find((item) => item.type === "response" && item.id === "test");
  assert.ok(response, `pi 未返回 RPC 响应：${result.stderr}`);
  assert.equal(response.success, true, response.error);
  return response;
}

const probeRoot = mkdtempSync(join(tmpdir(), "pmp-pi-probe-"));
const probe = spawnSync(PI, [...PI_ARGS, "--version"], {
  cwd: probeRoot, encoding: "utf8", windowsHide: true, timeout: 15_000,
  env: isolatedEnv(probeRoot, join(probeRoot, "agent"), join(probeRoot, "sessions")),
});
rmSync(probeRoot, { recursive: true, force: true });
const PI_SKIP = !process.env.PI_TEST_COMMAND && !PI_ARGS.length && probe.error?.code === "ENOENT"
  ? "未安装 pi，跳过真机用例" : false;
if (!PI_SKIP) {
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr?.slice(-1000));
}

function pmpCommand(response) {
  return response.data.commands.find((command) => command.name === "pmp");
}

async function proposal(projectRoot, text) {
  const end = Date.now() + 5_000;
  do {
    const found = listStagedProposals(projectRoot, { all: true }).find((item) => item.rawText === text);
    if (found?.status !== "analyzing") return found;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  } while (Date.now() < end);
  return listStagedProposals(projectRoot, { all: true }).find((item) => item.rawText === text);
}

test("安装器按 .pi/settings.json 所在目录解析相对扩展路径，不重复添加", async (t) => {
  const root = project(t, { nearRepo: true });
  const piDir = join(root, ".pi");
  mkdirSync(piDir);
  const configured = relative(piDir, PMP_EXTENSION);
  writeFileSync(join(piDir, "settings.json"), `${JSON.stringify({ extensions: ["用户扩展", configured] })}\n`);
  const preview = await setupProject({ project: root, skipModels: true });
  assert.deepEqual(preview.files.piSettings.content.extensions, ["用户扩展", configured, GUARD_EXTENSION]);
});

test("安装器保留误相对项目根的旧路径，并追加 pi 可解析的正确扩展路径", async (t) => {
  const root = project(t, { nearRepo: true });
  const piDir = join(root, ".pi");
  mkdirSync(piDir);
  const legacy = relative(root, PMP_EXTENSION);
  writeFileSync(join(piDir, "settings.json"), `${JSON.stringify({ extensions: ["用户扩展", legacy] })}\n`);
  const preview = await setupProject({ project: root, skipModels: true });
  const expected = ["用户扩展", legacy, GUARD_EXTENSION];
  if (!isAbsolute(legacy)) {
    assert.equal(existsSync(resolve(piDir, legacy)), false, "旧路径应是 pi 无法解析的项目根相对路径");
    expected.push(PMP_EXTENSION);
  }
  assert.deepEqual(preview.files.piSettings.content.extensions, expected);
});

test("仓库项目入口与安装器加载同一扩展", async () => {
  const entry = await import("../.pi/extensions/pmp.js");
  assert.equal(entry.default, registerPmpExtension);
});

test("真实 pi 在合成项目自动发现仓库 .pi/extensions/pmp.js 入口", { skip: PI_SKIP }, (t) => {
  const root = project(t, { entry: true });
  const command = pmpCommand(rpc(t, root, { type: "get_commands" }));
  assert.ok(command, "真实 pi 未发现 /pmp；禁止继续发送命令以免落到模型");
  assert.equal(realpathSync(command.sourceInfo.path), realpathSync(join(root, ".pi/extensions/pmp.js")));
});

test("安装项目由真实 pi 自动发现 /pmp，并离线旁路写入合成计划库", { skip: PI_SKIP }, async (t) => {
  const root = project(t, { initialized: true });
  await setupProject({ project: root, skipModels: true, write: true });
  const command = pmpCommand(rpc(t, root, { type: "get_commands" }));
  assert.ok(command, "安装项目未发现 /pmp；禁止发送命令");
  const text = "真机旁路：补充离线验收说明";
  const response = rpc(t, root, { type: "prompt", message: `/pmp ${text}` });
  assert.equal(response.data.disposition, "handled");
  const found = await proposal(root, text);
  assert.ok(found, "原话未写入合成计划库");
  assert.equal(found.status, "failed", "合成项目未配置后台模型");
  const store = new ProjectStore(root, { readOnly: true });
  try {
    assert.deepEqual(store.input(found.inputId), {
      id: found.inputId, kind: "user", text, source: "direct:user:pmp:pi",
    });
  } finally {
    store.close();
  }
});

test("主任务忙时 /pmp 仍立即旁路录入", async (t) => {
  const root = project(t, { initialized: true });
  const commands = new Map();
  registerPmpExtension({ on() {}, registerCommand(name, value) { commands.set(name, value); } });
  const text = "忙时旁路：追加跨平台 CI 验证";
  await commands.get("pmp").handler(text, { cwd: root, hasUI: false, isIdle: () => false, ui: {} });
  assert.equal((await proposal(root, text))?.rawText, text);
});
