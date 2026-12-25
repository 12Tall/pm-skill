import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";

import { ejectHosts, hostStatus, injectHosts } from "../src/host-inject.js";

const ROOT = realpathSync.native(resolve(import.meta.dirname, ".."));
const CLI = join(ROOT, "src", "host-inject-cli.js");
const WINDOWS = process.platform === "win32";

function temporary(t, prefix) {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function environment(home, bin, extra = {}) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    // 只暴露假 CLI，避免检测到本机真实安装的宿主。
    PATH: bin,
    ...extra,
  };
}

function fakeCommand(bin, name, javascript = "") {
  mkdirSync(bin, { recursive: true });
  const script = join(bin, `${name}-fake.mjs`);
  writeFileSync(script, javascript || "process.exit(0);\n");
  if (WINDOWS) {
    writeFileSync(join(bin, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    writeFileSync(join(bin, name), `#!${process.execPath}\nimport ${JSON.stringify(script)};\n`, { mode: 0o755 });
  }
  return script;
}

function byHost(results, host) {
  const rows = Array.isArray(results) ? results : results.hosts;
  const row = rows.find((item) => item.host === host);
  assert.ok(row, `缺少宿主结果：${host}`);
  assert.deepEqual(Object.keys(row).sort(), ["actions", "detected", "host", "notices", "status"]);
  return row;
}

function assertPointsTo(path, expected) {
  assert.equal(lstatSync(path).isSymbolicLink(), true, path);
  assert.equal(realpathSync.native(path), realpathSync.native(expected));
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function piProgram() {
  return `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
const home = process.env.HOME || process.env.USERPROFILE;
const settings = join(home, ".pi", "agent", "settings.json");
const args = process.argv.slice(2);
mkdirSync(dirname(settings), { recursive: true });
appendFileSync(join(dirname(settings), "argv.jsonl"), JSON.stringify(args) + "\\n");
const before = existsSync(settings) ? JSON.parse(readFileSync(settings, "utf8")) : {};
before.packages ??= [];
if (args[0] === "install") {
  if (process.env.FAKE_PI_FAIL === "1") { writeFileSync(settings, JSON.stringify({ packages: ["损坏"] })); process.exit(9); }
  const stored = relative(dirname(settings), args[1]) || ".";
  if (!before.packages.includes(stored)) before.packages.push(stored);
} else if (args[0] === "remove") {
  before.packages = before.packages.filter((item) => item !== args[1] && resolve(dirname(settings), item) !== args[1]);
}
writeFileSync(settings, JSON.stringify(before, null, 2) + "\\n");
`;
}

test("宿主检测覆盖PATH、配置目录、not-detected与pi cli-missing四态", async (t) => {
  const home = temporary(t, "pm-host-detect-");
  const bin = temporary(t, "pm-host-detect-bin-");
  fakeCommand(bin, "codex");
  mkdirSync(join(home, ".claude"));
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });

  const status = await hostStatus({ home, skill: ROOT, env: environment(home, bin) });
  assert.equal(byHost(status, "claude-code").detected, true, "配置目录应视为检测到");
  assert.equal(byHost(status, "codex").detected, true, "PATH命令应视为检测到");
  assert.equal(byHost(status, "antigravity").status, "not-detected");
  assert.equal(byHost(status, "pi").status, "cli-missing");
  assert.equal(existsSync(join(home, ".gemini")), false, "未检测宿主不得创建目录");
});

test("四宿主注入幂等，链接目标、Codex用户钩子与agy插件均正确", async (t) => {
  const home = temporary(t, "pm-host-all-");
  const bin = temporary(t, "pm-host-all-bin-");
  for (const cli of ["claude", "codex", "agy"]) fakeCommand(bin, cli);
  fakeCommand(bin, "pi", piProgram());
  const hooksPath = join(home, ".codex", "hooks.json");
  mkdirSync(dirname(hooksPath), { recursive: true });
  const userHook = { type: "command", command: "node user-hook.js" };
  writeFileSync(hooksPath, `${JSON.stringify({ UserPromptSubmit: [userHook], keep: true })}\n`);
  const env = environment(home, bin);

  const first = await injectHosts({ home, skill: ROOT, env });
  for (const host of ["claude-code", "codex", "antigravity", "pi"]) {
    assert.ok(["injected", "unchanged"].includes(byHost(first, host).status));
  }
  assertPointsTo(join(home, ".claude", "skills", "pm-skill"), ROOT);
  assertPointsTo(join(home, ".claude", "skills", "pmp"), join(ROOT, "hosts", "claude-code", "pmp"));
  assertPointsTo(join(home, ".codex", "skills", "pm-skill"), ROOT);
  assertPointsTo(join(home, ".codex", "skills", "pmp"), join(ROOT, "hosts", "pmp"));
  assertPointsTo(join(home, ".gemini", "config", "skills", "pm-skill"), ROOT);
  assertPointsTo(join(home, ".gemini", "config", "skills", "pmp"), join(ROOT, "hosts", "pmp"));
  assert.equal(existsSync(join(home, ".gemini", "config", "plugins", "pmp", "plugin.json")), true);
  assert.equal(existsSync(join(home, ".gemini", "config", "plugins", "pmp", "hooks.json")), true);

  if (WINDOWS) {
    assert.deepEqual(readJson(hooksPath), { UserPromptSubmit: [userHook], keep: true });
    assert.ok(byHost(first, "codex").notices.some((notice) => /Windows/u.test(notice)));
  } else {
    const hooks = readJson(hooksPath);
    assert.equal(hooks.keep, true);
    assert.ok(JSON.stringify(hooks).includes("user-hook.js"));
    assert.ok(JSON.stringify(hooks).includes("pmp-submit.js"));
    assert.ok(byHost(first, "codex").notices.some((notice) => notice.includes("/hooks")));
  }

  const tracked = [
    join(home, ".pm-skill", "hosts.json"),
    hooksPath,
    join(home, ".gemini", "config", "plugins", "pmp", "plugin.json"),
    join(home, ".gemini", "config", "plugins", "pmp", "hooks.json"),
    join(home, ".pi", "agent", "settings.json"),
  ];
  const bytes = new Map(tracked.map((path) => [path, readFileSync(path)]));
  const second = await injectHosts({ home, skill: ROOT, env });
  for (const host of ["claude-code", "codex", "antigravity", "pi"]) {
    assert.equal(byHost(second, host).status, "unchanged");
  }
  for (const [path, value] of bytes) assert.deepEqual(readFileSync(path), value, path);
});

test("单一宿主冲突时不部分写入，其余宿主仍成功", async (t) => {
  const home = temporary(t, "pm-host-conflict-");
  const bin = temporary(t, "pm-host-conflict-bin-");
  fakeCommand(bin, "claude");
  fakeCommand(bin, "codex");
  const foreign = join(home, ".codex", "skills", "pm-skill");
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, "foreign.txt"), "用户内容");
  const hooks = join(home, ".codex", "hooks.json");
  mkdirSync(dirname(hooks), { recursive: true });
  writeFileSync(hooks, "{\"keep\":true}\n");
  const before = readFileSync(hooks);

  const result = await injectHosts({ home, skill: ROOT, env: environment(home, bin) });
  assert.equal(byHost(result, "codex").status, "conflict");
  assert.ok(byHost(result, "codex").notices.some((notice) => notice.includes(foreign)));
  assert.deepEqual(readFileSync(hooks), before);
  assert.equal(existsSync(join(home, ".codex", "skills", "pmp")), false);
  assert.equal(readFileSync(join(foreign, "foreign.txt"), "utf8"), "用户内容");
  assert.ok(["injected", "unchanged"].includes(byHost(result, "claude-code").status));
  assertPointsTo(join(home, ".claude", "skills", "pm-skill"), ROOT);
});

test("CLI遇到个别宿主冲突输出完整结果并返回2", (t) => {
  const home = temporary(t, "pm-host-cli-conflict-");
  const bin = temporary(t, "pm-host-cli-conflict-bin-");
  fakeCommand(bin, "claude");
  fakeCommand(bin, "codex");
  mkdirSync(join(home, ".codex", "skills", "pm-skill"), { recursive: true });
  const result = spawnSync(process.execPath, [CLI, "inject", "--home", home, "--skill", ROOT], {
    encoding: "utf8",
    shell: false,
    env: environment(home, bin),
    windowsHide: true,
  });
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, "");
  const value = JSON.parse(result.stdout);
  assert.equal(byHost(value, "codex").status, "conflict");
  assert.ok(["injected", "unchanged"].includes(byHost(value, "claude-code").status));
});

test("migrate只接管可确认的pm-skill，备份逐字节一致并拒绝含.pm目录", async (t) => {
  const home = temporary(t, "pm-host-migrate-");
  const bin = temporary(t, "pm-host-migrate-bin-");
  fakeCommand(bin, "claude");
  const legacy = join(home, ".claude", "skills", "pm-skill");
  mkdirSync(join(legacy, "nested"), { recursive: true });
  writeFileSync(join(legacy, "package.json"), "{\"name\":\"pm-skill\"}\n");
  const payload = Buffer.from([0, 1, 2, 13, 10, 255]);
  writeFileSync(join(legacy, "nested", "payload.bin"), payload);

  const migrated = await injectHosts({ home, skill: ROOT, only: ["claude-code"], migrate: true,
    env: environment(home, bin) });
  assert.ok(["injected", "unchanged"].includes(byHost(migrated, "claude-code").status));
  assertPointsTo(legacy, ROOT);
  const backupRoot = join(home, ".pm-skill", "backup");
  const backups = [];
  for (const stamp of readdirSync(backupRoot)) {
    const host = join(backupRoot, stamp, "claude-code");
    if (existsSync(host)) backups.push(host);
  }
  assert.equal(backups.length, 1);
  const found = (function walk(path) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) { const result = walk(child); if (result) return result; }
      else if (entry.name === "payload.bin") return child;
    }
    return null;
  })(backups[0]);
  assert.ok(found);
  assert.deepEqual(readFileSync(found), payload);

  const unsafeHome = temporary(t, "pm-host-migrate-unsafe-");
  const unsafe = join(unsafeHome, ".claude", "skills", "pm-skill");
  mkdirSync(join(unsafe, ".pm"), { recursive: true });
  writeFileSync(join(unsafe, "package.json"), "{\"name\":\"pm-skill\"}\n");
  writeFileSync(join(unsafe, ".pm", "project.sqlite"), "不可移动");
  const refused = await injectHosts({ home: unsafeHome, skill: ROOT, only: ["claude-code"], migrate: true,
    env: environment(unsafeHome, bin) });
  assert.equal(byHost(refused, "claude-code").status, "conflict");
  assert.equal(readFileSync(join(unsafe, ".pm", "project.sqlite"), "utf8"), "不可移动");

  const foreignHome = temporary(t, "pm-host-migrate-foreign-");
  const foreign = join(foreignHome, ".claude", "skills", "pm-skill");
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, "package.json"), "{\"name\":\"other\"}\n");
  const foreignResult = await injectHosts({ home: foreignHome, skill: ROOT, only: ["claude-code"], migrate: true,
    env: environment(foreignHome, bin) });
  assert.equal(byHost(foreignResult, "claude-code").status, "conflict");
  assert.equal(readFileSync(join(foreign, "package.json"), "utf8"), "{\"name\":\"other\"}\n");
});

test("Codex eject只移除自己的钩子并保留用户钩子", { skip: WINDOWS ? "Windows按契约不写Codex钩子" : false }, async (t) => {
  const home = temporary(t, "pm-host-codex-eject-");
  const bin = temporary(t, "pm-host-codex-eject-bin-");
  fakeCommand(bin, "codex");
  const hooksPath = join(home, ".codex", "hooks.json");
  mkdirSync(dirname(hooksPath), { recursive: true });
  writeFileSync(hooksPath, '{"UserPromptSubmit":[{"type":"command","command":"node user.js"}],"keep":true}\n');
  const env = environment(home, bin);
  await injectHosts({ home, skill: ROOT, only: ["codex"], env });
  assert.match(readFileSync(hooksPath, "utf8"), /pmp-submit\.js/u);

  await ejectHosts({ home, skill: ROOT, only: ["codex"], env });
  const hooks = readJson(hooksPath);
  assert.equal(hooks.keep, true);
  assert.match(JSON.stringify(hooks), /user\.js/u);
  assert.doesNotMatch(JSON.stringify(hooks), /pmp-submit\.js/u);
});

test("eject只删未变受管项，保留用户改过的文件与备份提示", async (t) => {
  const home = temporary(t, "pm-host-eject-");
  const bin = temporary(t, "pm-host-eject-bin-");
  fakeCommand(bin, "agy");
  const env = environment(home, bin);
  await injectHosts({ home, skill: ROOT, only: ["antigravity"], env });
  const hooks = join(home, ".gemini", "config", "plugins", "pmp", "hooks.json");
  writeFileSync(hooks, `${readFileSync(hooks, "utf8")}\n用户修改\n`);

  const result = await ejectHosts({ home, skill: ROOT, only: ["antigravity"], env });
  assert.equal(existsSync(hooks), true);
  assert.match(readFileSync(hooks, "utf8"), /用户修改/u);
  assert.ok(["conflict", "unchanged", "failed"].includes(byHost(result, "antigravity").status));
});

test("pi安装失败时settings.json逐字节还原", async (t) => {
  const home = temporary(t, "pm-host-pi-rollback-");
  const bin = temporary(t, "pm-host-pi-rollback-bin-");
  fakeCommand(bin, "pi", piProgram());
  const settings = join(home, ".pi", "agent", "settings.json");
  mkdirSync(dirname(settings), { recursive: true });
  const original = Buffer.from('{"packages":["keep"],"user":true}\n');
  writeFileSync(settings, original);

  const result = await injectHosts({ home, skill: ROOT, only: ["pi"],
    env: environment(home, bin, { FAKE_PI_FAIL: "1" }) });
  assert.equal(byHost(result, "pi").status, "failed");
  assert.deepEqual(readFileSync(settings), original);
});

test("dry-run完整规划且不写任何文件", async (t) => {
  const home = temporary(t, "pm-host-dry-");
  const bin = temporary(t, "pm-host-dry-bin-");
  fakeCommand(bin, "claude");
  const before = readdirSync(home);
  const result = await injectHosts({ home, skill: ROOT, dryRun: true, env: environment(home, bin) });
  assert.equal(byHost(result, "claude-code").status, "planned");
  assert.deepEqual(readdirSync(home), before);
});

test("宿主改写自己的设置后，pi与Codex仍可查看、重复注入和撤销", async (t) => {
  const home = temporary(t, "pm-host-drift-");
  const bin = temporary(t, "pm-host-drift-bin-");
  fakeCommand(bin, "pi", piProgram());
  fakeCommand(bin, "codex");
  const env = environment(home, bin);
  const only = ["codex", "pi"];
  await injectHosts({ home, skill: ROOT, only, env });
  const settings = join(home, ".pi", "agent", "settings.json");
  writeFileSync(settings, JSON.stringify({ ...readJson(settings), defaultModel: "用户新选的模型" }));
  const hooks = join(home, ".codex", "hooks.json");
  if (!WINDOWS) {
    const value = readJson(hooks);
    value.hooks.Stop = [{ hooks: [{ type: "command", command: "node later.js" }] }];
    writeFileSync(hooks, JSON.stringify(value));
  }
  for (const operation of [hostStatus, injectHosts]) {
    const result = await operation({ home, skill: ROOT, only, env });
    for (const host of only) assert.equal(byHost(result, host).status, "unchanged", `${operation.name}:${host}`);
  }
  await ejectHosts({ home, skill: ROOT, only, env });
  assert.equal(readJson(settings).defaultModel, "用户新选的模型");
  assert.deepEqual(readJson(settings).packages, []);
  if (!WINDOWS) {
    assert.doesNotMatch(readFileSync(hooks, "utf8"), /pmp-submit/u);
    assert.match(readFileSync(hooks, "utf8"), /later\.js/u);
  }
  const after = await hostStatus({ home, skill: ROOT, only, env });
  for (const host of only) assert.equal(byHost(after, host).status, "not-injected", host);
});

test("单个宿主父目录是链接或设置损坏时只让该宿主失败", async (t) => {
  const home = temporary(t, "pm-host-unsafe-");
  const bin = temporary(t, "pm-host-unsafe-bin-");
  const outside = temporary(t, "pm-host-unsafe-out-");
  fakeCommand(bin, "claude");
  fakeCommand(bin, "pi", piProgram());
  mkdirSync(join(home, ".codex"));
  symlinkSync(outside, join(home, ".codex", "skills"), WINDOWS ? "junction" : "dir");
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "settings.json"), "{坏");
  const result = await injectHosts({ home, skill: ROOT, env: environment(home, bin) });
  assert.equal(byHost(result, "codex").status, "failed");
  assert.equal(byHost(result, "pi").status, "failed");
  assert.equal(byHost(result, "claude-code").status, "injected");
  assert.deepEqual(readdirSync(outside), []);
});

test("受管链接换到新位置时写入失败，会还原为原目标", { skip: WINDOWS }, async (t) => {
  const home = temporary(t, "pm-host-undo-");
  const bin = temporary(t, "pm-host-undo-bin-");
  fakeCommand(bin, "agy");
  const env = environment(home, bin);
  const old = join(temporary(t, "pm-host-old-"), "skill");
  mkdirSync(old);
  writeFileSync(join(old, "package.json"), '{"name":"pm-skill"}');
  await injectHosts({ home, skill: old, only: ["antigravity"], env });
  const link = join(home, ".gemini/config/skills/pm-skill");
  assert.equal(readlinkSync(link), old);
  const plugin = join(home, ".gemini/config/plugins/pmp");
  chmodSync(plugin, 0o500);
  try {
    const result = await injectHosts({ home, skill: ROOT, only: ["antigravity"], env });
    assert.equal(byHost(result, "antigravity").status, "failed");
    assert.equal(readlinkSync(link), old);
  } finally { chmodSync(plugin, 0o700); }
});

test("经技能链接运行的命令行入口与直接运行一致", (t) => {
  const root = temporary(t, "pm-host-link-main-");
  const link = join(root, "pm-skill");
  symlinkSync(ROOT, link, WINDOWS ? "junction" : "dir");
  for (const name of ["project-cli", "cli", "roles-cli", "pmp-cli", "session-boot-cli", "backup-cli", "host-inject-cli"]) {
    const result = spawnSync(process.execPath, [join(link, "src", `${name}.js`), "--help"], { encoding: "utf8", timeout: 20_000 });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.ok(result.stdout.length > 0, `${name} 经链接运行时没有输出`);
  }
  const server = spawnSync(process.execPath, [join(link, "src", "mcp-server.js")], {
    encoding: "utf8", timeout: 20_000,
    input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "测试", version: "1" } } })}\n`,
  });
  assert.match(server.stdout, /"id":1/u);
});

test("PATH 上以链接形式安装的命令也能检测到，撤销结果为 ejected", { skip: WINDOWS }, async (t) => {
  const home = temporary(t, "pm-host-linked-cli-");
  const real = temporary(t, "pm-host-linked-real-");
  const bin = temporary(t, "pm-host-linked-bin-");
  fakeCommand(real, "pi", piProgram());
  symlinkSync(join(real, "pi"), join(bin, "pi"));
  symlinkSync(join(real, "不存在"), join(bin, "codex"));
  const env = environment(home, bin);
  const result = await injectHosts({ home, skill: ROOT, env });
  assert.equal(byHost(result, "pi").status, "injected");
  assert.equal(byHost(result, "codex").status, "not-detected", "悬空链接不算已安装");
  assert.equal(byHost(await ejectHosts({ home, skill: ROOT, env }), "pi").status, "ejected");
});

test("撤销与备份都拒绝经链接写到 HOME 之外", { skip: WINDOWS }, async (t) => {
  const home = temporary(t, "pm-host-escape-");
  const outside = temporary(t, "pm-host-escape-out-");
  const bin = temporary(t, "pm-host-escape-bin-");
  fakeCommand(bin, "codex");
  const env = environment(home, bin);
  await injectHosts({ home, skill: ROOT, env });
  renameSync(join(home, ".codex/skills"), join(outside, "skills"));
  symlinkSync(join(outside, "skills"), join(home, ".codex/skills"));
  assert.notEqual(byHost(await ejectHosts({ home, skill: ROOT, env }), "codex").status, "ejected");
  assert.deepEqual(readdirSync(join(outside, "skills")).sort(), ["pm-skill", "pmp"]);

  const other = temporary(t, "pm-host-escape-backup-");
  const legacy = join(other, ".claude/skills/pm-skill");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "package.json"), '{"name":"pm-skill"}');
  mkdirSync(join(other, ".pm-skill"));
  mkdirSync(join(outside, "backup"));
  symlinkSync(join(outside, "backup"), join(other, ".pm-skill/backup"));
  const result = await injectHosts({ home: other, skill: ROOT, only: ["claude-code"], migrate: true, env: environment(other, bin) });
  assert.equal(byHost(result, "claude-code").status, "failed");
  assert.deepEqual(readdirSync(join(outside, "backup")), []);
  assert.equal(readFileSync(join(legacy, "package.json"), "utf8"), '{"name":"pm-skill"}');
});

test("migrate 不接管指向其他项目 hosts/pmp 的链接", async (t) => {
  const home = temporary(t, "pm-host-foreign-pmp-");
  const bin = temporary(t, "pm-host-foreign-pmp-bin-");
  const foreign = join(temporary(t, "pm-host-foreign-project-"), "其他项目");
  mkdirSync(join(foreign, "hosts/pmp"), { recursive: true });
  mkdirSync(join(home, ".claude/skills"), { recursive: true });
  const link = join(home, ".claude/skills/pmp");
  symlinkSync(join(foreign, "hosts/pmp"), link, WINDOWS ? "junction" : "dir");
  const result = await injectHosts({ home, skill: ROOT, only: ["claude-code"], migrate: true, env: environment(home, bin) });
  assert.equal(byHost(result, "claude-code").status, "conflict");
  assertPointsTo(link, join(foreign, "hosts/pmp"));
});

test("用户改过的 Codex 钩子命令不会在撤销时被删", { skip: WINDOWS }, async (t) => {
  const home = temporary(t, "pm-host-codex-edited-");
  const bin = temporary(t, "pm-host-codex-edited-bin-");
  fakeCommand(bin, "codex");
  const env = environment(home, bin);
  await injectHosts({ home, skill: ROOT, env });
  const hooks = join(home, ".codex/hooks.json");
  const value = readJson(hooks);
  value.hooks.UserPromptSubmit[0].hooks[0].command = "'node' '/other/src/pmp-submit.js' '--host' 'codex'";
  writeFileSync(hooks, JSON.stringify(value));
  assert.equal(byHost(await ejectHosts({ home, skill: ROOT, env }), "codex").status, "conflict");
  assert.deepEqual(readJson(hooks), value);
});

test("pi 撤销后清单写入失败会还原 settings.json", { skip: WINDOWS }, async (t) => {
  const home = temporary(t, "pm-host-pi-eject-");
  const bin = temporary(t, "pm-host-pi-eject-bin-");
  fakeCommand(bin, "pi", piProgram());
  const env = environment(home, bin);
  await injectHosts({ home, skill: ROOT, env });
  const settings = join(home, ".pi/agent/settings.json");
  const before = readFileSync(settings);
  chmodSync(join(home, ".pm-skill"), 0o500);
  try {
    assert.equal(byHost(await ejectHosts({ home, skill: ROOT, env }), "pi").status, "failed");
    assert.deepEqual(readFileSync(settings), before);
  } finally { chmodSync(join(home, ".pm-skill"), 0o700); }
});

test("撤销 Codex 只删清单登记的那条命令，不删另一仓库的同类钩子", { skip: WINDOWS }, async (t) => {
  const home = temporary(t, "pm-host-codex-two-");
  const bin = temporary(t, "pm-host-codex-two-bin-");
  fakeCommand(bin, "codex");
  const env = environment(home, bin);
  await injectHosts({ home, skill: ROOT, env });
  const path = join(home, ".codex/hooks.json");
  const value = readJson(path);
  const other = "'node' '/other/src/pmp-submit.js' '--host' 'codex'";
  value.hooks.UserPromptSubmit.push({ hooks: [{ type: "command", command: other }] });
  writeFileSync(path, JSON.stringify(value));
  assert.equal(byHost(await ejectHosts({ home, skill: ROOT, env }), "codex").status, "ejected");
  assert.deepEqual(readJson(path).hooks.UserPromptSubmit, [{ hooks: [{ type: "command", command: other }] }]);
});

test("旧管理记录的父目录是链接时不移动外部文件", { skip: WINDOWS }, async (t) => {
  const home = temporary(t, "pm-host-record-link-");
  const outside = temporary(t, "pm-host-record-out-");
  const bin = temporary(t, "pm-host-record-bin-");
  const legacy = join(home, ".claude/skills/pm-skill");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "package.json"), '{"name":"pm-skill"}');
  writeFileSync(join(outside, "claude-code.json"), "外部");
  symlinkSync(outside, join(home, ".claude/.pm-skill-global"));
  const result = await injectHosts({ home, skill: ROOT, only: ["claude-code"], migrate: true, env: environment(home, bin) });
  assert.equal(byHost(result, "claude-code").status, "failed");
  assert.equal(readFileSync(join(outside, "claude-code.json"), "utf8"), "外部");
  assert.equal(lstatSync(legacy).isDirectory(), true);
});

test("接入未变但清单过时时会刷新清单，并保留备份记录", { skip: WINDOWS }, async (t) => {
  const home = temporary(t, "pm-host-heal-");
  const bin = temporary(t, "pm-host-heal-bin-");
  fakeCommand(bin, "codex");
  const env = environment(home, bin);
  await injectHosts({ home, skill: ROOT, env });
  const path = join(home, ".pm-skill/hosts.json");
  const value = readJson(path);
  delete value.hosts.codex.items.find((item) => item.type === "codex-hook").command;
  value.hosts.codex.backups = ["/旧备份"];
  writeFileSync(path, JSON.stringify(value));
  assert.equal(byHost(await injectHosts({ home, skill: ROOT, env }), "codex").status, "unchanged");
  assert.deepEqual(readJson(path).hosts.codex.backups, ["/旧备份"]);
  assert.equal(byHost(await hostStatus({ home, skill: ROOT, env }), "codex").status, "unchanged");
});
