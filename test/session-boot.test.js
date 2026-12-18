import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { run as runRuntimeCli } from "../src/cli.js";
import { readProgressSnapshot, renderProgressSummary } from "../src/progress-file.js";
import { run as runProjectCli } from "../src/project-cli.js";
import { ProjectStore } from "../src/project-store.js";
import { boot, run } from "../src/session-boot-cli.js";
import { RuntimeStore } from "../src/store.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MCP_SERVER = fileURLToPath(new URL("../src/mcp-server.js", import.meta.url));

function temporaryProject(t) {
  const project = mkdtempSync(join(tmpdir(), "pm-session-boot-"));
  t.after(() => rmSync(project, { recursive: true, force: true, maxRetries: 5 }));
  return project;
}

async function initializedProject(t) {
  const project = temporaryProject(t);
  const initialized = await runProjectCli([
    "init", "--project", project, "--name", "启动聚合", "--objective", "一次读取启动状态",
  ]);
  return { project, initialized };
}

function filesUnder(root) {
  const files = [];
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) files.push(relative(root, path).replaceAll("\\", "/"));
    }
  }
  return files.sort();
}

function mcpCall(capability, args) {
  const request = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "pm_call",
      arguments: { capability, arguments: args },
    },
  };
  const child = spawnSync(process.execPath, [MCP_SERVER], {
    cwd: ROOT,
    env: { ...process.env, PM_SKILL_USAGE_LOG: "0" },
    input: `${JSON.stringify(request)}\n`,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, "");
  return JSON.parse(child.stdout.trim());
}

async function seedCompleteProject(t) {
  const { project, initialized } = await initializedProject(t);
  const longTitle = `进行中-${"长".repeat(260)}`;
  const store = new ProjectStore(project);
  try {
    store.apply({
      expectedRevision: 1,
      actor: "test",
      reason: "seed boot",
      changes: [
        { op: "input.add", id: "U-BOOT", kind: "user", text: "启动需求", source: "test" },
        { op: "node.add", id: "Z-DONE", title: "已完成", state: "done", acceptance: "通过", evidence: "证据" },
        { op: "node.add", id: "B-PLAN", title: "计划中", state: "planned" },
        { op: "node.add", id: "C-BLOCK", title: "受阻", state: "blocked" },
        { op: "node.add", id: "A-RUN", title: longTitle, state: "in_progress", acceptance: "完成实现" },
        {
          op: "intake.set",
          requestId: "U-BOOT",
          disposition: "pending",
          nodeIds: [],
          reason: "待处理",
          inputId: "U-BOOT",
        },
      ],
    });
  } finally {
    store.close();
  }

  const config = await runRuntimeCli(["defaults", "--host", "pi", "--preset", "recommended"]);
  const runtime = new RuntimeStore(initialized.dbPath);
  try {
    runtime.propose(config);
    runtime.confirm({ revision: 1, actor: "tester", evidence: "confirmed" });
  } finally {
    runtime.close();
  }
  return { project, longTitle };
}

test("session.boot聚合已建档项目、运行配置、进度、收件与宿主检查", async (t) => {
  const { project, longTitle } = await seedCompleteProject(t);
  const store = new ProjectStore(project);
  let expectedMarkdown;
  try {
    expectedMarkdown = renderProgressSummary(readProgressSnapshot(store));
  } finally {
    store.close();
  }

  const result = await boot({
    project,
    host: "pi",
    skipUpdateCheck: true,
    timeout: 1,
  });
  assert.equal(result.project.status, "ok");
  assert.equal(result.project.name, "启动聚合");
  assert.equal(result.project.revision, 2);
  assert.equal(result.project.counts.nodes, 4);
  assert.deepEqual(result.project.activeNodes.map(({ id, state }) => ({ id, state })), [
    { id: "A-RUN", state: "in_progress" },
    { id: "C-BLOCK", state: "blocked" },
    { id: "B-PLAN", state: "planned" },
  ]);
  assert.equal(result.project.activeNodes[0].title, longTitle.slice(0, 240));
  assert.equal(result.project.activeNodes.some(({ id }) => id === "Z-DONE"), false);
  assert.equal(result.runtime.status, "confirmed");
  assert.equal(result.runtime.revision, 1);
  assert.equal(result.runtime.schemaVersion, 3);
  assert.deepEqual(result.runtime.hosts, ["*"]);
  assert.equal(result.runtime.needsOnboarding, false);
  assert.deepEqual(result.progress, { status: "ok", markdown: expectedMarkdown });
  assert.deepEqual(result.update, { status: "skipped", reason: "skipped_by_flag" });
  assert.deepEqual(result.issueIntake, { status: "disabled" });
  assert.equal(result.hostCheck.host, "pi");
  assert.equal(result.hostCheck.status, result.hostCheck.ok ? "ok" : "incomplete");
  assert.deepEqual(
    result.hostCheck.missing,
    result.hostCheck.checks.filter(({ status }) => status !== "ok").map(({ id }) => id),
  );
  assert.equal(result.actionsRequired.some((item) => item.startsWith("M5:")), false);
  assert.equal(result.actionsRequired.some((item) => item.startsWith("M2:")), false);
  if (!result.hostCheck.ok) {
    assert.equal(result.actionsRequired.some((item) => item.startsWith("M6:")), true);
  }
});

test("session.boot对未建档项目优雅返回not_initialized并继续可执行项", async (t) => {
  const project = temporaryProject(t);
  const result = await boot({ project, skipUpdateCheck: true });
  assert.equal(result.project.status, "not_initialized");
  assert.equal(result.project.error.code, "NOT_INITIALIZED");
  for (const key of ["runtime", "progress", "issueIntake"]) {
    assert.deepEqual(result[key], { status: "skipped", reason: "project_not_initialized" });
  }
  assert.deepEqual(result.update, { status: "skipped", reason: "skipped_by_flag" });
  assert.deepEqual(result.hostCheck, { status: "skipped", reason: "host_not_specified" });
  assert.equal(result.actionsRequired.some((item) => item.startsWith("M1:")), true);
});

test("session.boot参数错误给出allowed且timeout限定1到120", async (t) => {
  const project = temporaryProject(t);
  await assert.rejects(
    run(["boot", "--project", project, "--host", "unknown"]),
    (error) => error.code === "INVALID_ARGUMENT" &&
      error.message.includes("allowed: claude-code, pi, antigravity"),
  );
  for (const timeout of ["0", "121", "1.5"]) {
    await assert.rejects(
      run(["boot", "--project", project, "--timeout", timeout]),
      (error) => error.code === "INVALID_ARGUMENT" && error.message.includes("1 to 120"),
    );
  }
  await assert.rejects(
    run(["boot", "--project", project, "--unknown", "x"]),
    (error) => error.code === "INVALID_ARGUMENT" && error.message.includes("allowed:"),
  );
});

test("实时更新检查不创建缓存文件", async (t) => {
  const { project } = await initializedProject(t);
  writeFileSync(join(project, "package.json"), JSON.stringify({ version: "0.1.0" }));
  const before = filesUnder(project);
  const result = await boot({ project, skill: project, timeout: 1 });
  assert.equal(result.update.status, "unknown");
  assert.equal(result.update.reason, "no_remote");
  assert.deepEqual(filesUnder(project), before);
  for (const path of before) assert.equal(statSync(join(project, path)).isFile(), true);
});

test("pm_call可调用session.boot且默认tools/list仍只由元工具组成", async (t) => {
  const { project } = await initializedProject(t);
  const response = mcpCall("session.boot", {
    project,
    skipUpdateCheck: true,
    timeout: 1,
  });
  assert.equal(response.error, undefined);
  assert.equal(response.result.isError, false);
  assert.equal(response.result.structuredContent.project.status, "ok");
  assert.deepEqual(response.result.structuredContent.update, {
    status: "skipped",
    reason: "skipped_by_flag",
  });
});

test("R1a session.boot以只读模式打开计划库，遇热回滚日志拒绝隐式写库且字节不变", async (t) => {
  const { project } = await initializedProject(t);
  const dbPath = join(project, ".pm", "project.sqlite");

  const readOnlyStore = new ProjectStore(project, { readOnly: true });
  try {
    assert.equal(readOnlyStore.info().revision, 1);
    assert.throws(
      () => readOnlyStore.captureInput({ label: "other", text: "禁止写入" }),
      /readonly|read-only/iu,
    );
  } finally {
    readOnlyStore.close();
  }

  // 切到 DELETE 日志模式并构造最小热回滚日志头，确认 boot() 不做隐式写回恢复
  const raw = new DatabaseSync(dbPath);
  try {
    raw.exec("PRAGMA journal_mode = DELETE");
  } finally {
    raw.close();
  }
  const journalPath = `${dbPath}-journal`;
  const hotJournal = Buffer.alloc(512);
  Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]).copy(hotJournal, 0);
  hotJournal.writeInt32BE(1, 8);
  hotJournal.writeUInt32BE(0x12345678, 12);
  hotJournal.writeUInt32BE(1, 16);
  hotJournal.writeUInt32BE(512, 20);
  hotJournal.writeUInt32BE(4096, 24);
  writeFileSync(journalPath, hotJournal);

  const dbBefore = readFileSync(dbPath);
  const journalBefore = readFileSync(journalPath);
  await assert.rejects(() => boot({ project, skipUpdateCheck: true }));
  assert.deepEqual(readFileSync(dbPath), dbBefore);
  assert.deepEqual(readFileSync(journalPath), journalBefore);
});

test("R1b MCP调用session.boot拒绝相对skill路径", async (t) => {
  const { project } = await initializedProject(t);
  const response = mcpCall("session.boot", {
    project,
    skill: ".",
    skipUpdateCheck: true,
  });
  assert.equal(response.error, undefined);
  assert.equal(response.result.isError, true);
  assert.equal(response.result.structuredContent.error.code, "INVALID_ARGUMENT");
  assert.match(response.result.structuredContent.error.message, /skill must be an absolute path/u);
});

test("M5 只认已确认的 git.issueIntake，配置不受简报条数与截断影响", async (t) => {
  const { project } = await seedCompleteProject(t);
  const config = {
    repo: "team/demo", allow: Array.from({ length: 35 }, (_, i) => `member-${i}`),
    label: "todo", schedule: "manual",
  };
  const store = new ProjectStore(project);
  try {
    const fact = { op: "fact.set", certainty: "confirmed", inputId: "U-BOOT" };
    store.apply({
      expectedRevision: 2, actor: "test", reason: "收件配置",
      changes: [
        ...Array.from({ length: 51 }, (_, i) => ({ ...fact, key: `a${i}`, value: "x" })),
        { ...fact, key: "git.issueIntake", value: JSON.stringify(config) },
      ],
    });
    const result = await boot({ project, skipUpdateCheck: true });
    assert.deepEqual(result.issueIntake, { status: "enabled", ...config });
    assert.ok(result.actionsRequired.some((item) => item.startsWith("M5:")));
    store.apply({
      expectedRevision: 3, actor: "test", reason: "配置错误",
      changes: [{ ...fact, key: "git.issueIntake", value: "{" }],
    });
    const broken = await boot({ project, skipUpdateCheck: true });
    assert.equal(broken.issueIntake.status, "error");
    assert.equal(broken.progress.status, "ok");
  } finally {
    store.close();
  }
});

test("M2 已确认名单不含当前宿主时提示重新确认", async (t) => {
  const { project, initialized } = await initializedProject(t);
  const config = await runRuntimeCli(["defaults", "--host", "pi", "--preset", "recommended"]);
  const runtime = new RuntimeStore(initialized.dbPath);
  try {
    runtime.propose({ ...config, hosts: ["pi"] });
    runtime.confirm({ revision: 1, actor: "tester", evidence: "confirmed" });
  } finally {
    runtime.close();
  }
  const result = await boot({ project, host: "antigravity", skipUpdateCheck: true });
  assert.equal(result.runtime.needsOnboarding, true);
});

test("全局接入后session.boot只读提示新增宿主候选", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pm-global-boot-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const { project } = await initializedProject(t);
  mkdirSync(join(home, ".codex"));
  const env = { ...process.env, HOME: home, USERPROFILE: home };

  const invoke = (script, args) => {
    const child = spawnSync(process.execPath, [join(ROOT, script), ...args], {
      cwd: ROOT,
      env,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, "");
    return JSON.parse(child.stdout.trim());
  };
  const start = () => invoke("src/session-boot-cli.js", [
    "boot", "--project", project, "--skip-update-check",
  ]);
  const globalHints = (result) => result.actionsRequired.filter((item) =>
    item.includes("skill.global-doctor"));
  const snapshot = (root) => {
    const entries = [];
    const visit = (directory) => {
      for (const name of readdirSync(directory)) {
        const path = join(directory, name);
        const relativePath = relative(root, path).replaceAll("\\", "/");
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) entries.push([relativePath, "link", readlinkSync(path)]);
        else if (stat.isDirectory()) {
          entries.push([relativePath, "directory"]);
          visit(path);
        } else entries.push([relativePath, "file", readFileSync(path).toString("base64")]);
      }
    };
    visit(root);
    return entries.sort((a, b) => a[0].localeCompare(b[0]));
  };

  assert.deepEqual(globalHints(start()), []);
  const installed = invoke("scripts/global.js", ["install", "--host", "agents", "--write"]);
  assert.equal(installed.hosts[0].status, "linked");

  const before = snapshot(home);
  const result = start();
  assert.deepEqual(snapshot(home), before);
  assert.equal(globalHints(result).length, 1);
  assert.match(globalHints(result)[0], /skill\.global-doctor/u);
  assert.match(globalHints(result)[0], /codex/u);
  assert.doesNotMatch(globalHints(result)[0], /agents/u);
});
