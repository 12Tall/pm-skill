import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const SETUP = join(ROOT, "scripts", "setup.js");

function temporary(t, prefix) {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function git(cwd, args) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    env: { ...process.env, GIT_AUTHOR_NAME: "测试", GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "测试", GIT_COMMITTER_EMAIL: "test@example.invalid" },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function injector(version) {
  return `#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
const argv = process.argv.slice(2);
const command = argv.shift();
const value = (name) => argv[argv.indexOf(name) + 1];
const home = value("--home");
const dryRun = argv.includes("--dry-run");
const onlyText = value("--only");
const only = onlyText ? new Set(onlyText.split(",")) : null;
const executable = (name) => (process.env.PATH ?? "").split(delimiter).some((entry) =>
  [name, name + ".cmd", name + ".exe"].some((file) => existsSync(join(entry, file))));
const definitions = [["claude-code", "claude"], ["codex", "codex"], ["antigravity", "agy"], ["pi", "pi"]];
const hosts = definitions.filter(([host]) => !only || only.has(host)).map(([host, cli]) => {
  const detected = executable(cli);
  const marker = join(home, ".synthetic-injection", host);
  if (host === "codex" && process.env.FAKE_INJECT_CONFLICT === "1") {
    return { host, detected: true, status: "conflict", actions: [], notices: ["合成冲突"] };
  }
  if (command === "eject") {
    if (!dryRun) rmSync(marker, { force: true });
    return { host, detected, status: detected ? (dryRun ? "planned" : "injected") : "not-detected", actions: [], notices: [] };
  }
  if (!detected) return { host, detected: false, status: "not-detected", actions: [], notices: [] };
  if (!dryRun) { mkdirSync(join(home, ".synthetic-injection"), { recursive: true }); writeFileSync(marker, ${JSON.stringify(version)}); }
  return { host, detected: true, status: dryRun ? "planned" : "injected", actions: [], notices: [] };
});
process.stdout.write(JSON.stringify({ hosts }) + "\\n");
if (hosts.some((host) => host.status === "conflict")) process.exitCode = 2;
if (command === "inject" && !dryRun) writeFileSync(join(home, ".pm-skill", "hosts.json"), JSON.stringify({ format: 1, hosts: Object.fromEntries(hosts.filter((h) => h.status === "injected").map((h) => [h.host, {}])) }));
if (command === "eject" && !dryRun) { const file = join(home, ".pm-skill", "hosts.json"); const value = JSON.parse(readFileSync(file, "utf8")); for (const h of hosts) delete value.hosts[h.host]; writeFileSync(file, JSON.stringify(value)); }
`;
}

function commitVersion(repo, version, options = {}) {
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({ name: "pm-skill", version, type: "module" })}\n`);
  const path = join(repo, "src", "host-inject-cli.js");
  if (options.injectorMissing) rmSync(path, { force: true });
  else if (options.injectorCrash) writeFileSync(path, 'throw new Error("合成注入器崩溃");\n');
  else writeFileSync(path, injector(version));
  writeFileSync(join(repo, "版本.txt"), `${version}\n`);
  git(repo, ["add", "--all"]);
  git(repo, ["commit", "--quiet", "-m", `版本 ${version}`]);
  if (options.tag) git(repo, ["tag", options.tag]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function repository(t, prefix = "pm-setup-repo-") {
  const repo = temporary(t, prefix);
  mkdirSync(join(repo, "src"));
  git(repo, ["init", "--quiet"]);
  const commits = {};
  commits.v090 = commitVersion(repo, "0.9.0", { tag: "v0.9.0" });
  commits.v0100 = commitVersion(repo, "0.10.0", { tag: "v0.10.0" });
  commits.preview = commitVersion(repo, "0.11.0-beta.1", { tag: "v0.11.0-beta.1" });
  commits.missing = commitVersion(repo, "0.12.0", { tag: "missing-injector", injectorMissing: true });
  commits.crash = commitVersion(repo, "0.13.0", { tag: "crashing-injector", injectorCrash: true });
  return { repo, commits };
}

function fakeCli(directory, name) {
  mkdirSync(directory, { recursive: true });
  if (process.platform === "win32") {
    writeFileSync(join(directory, `${name}.cmd`), "@echo off\r\nexit /b 0\r\n");
  } else {
    const path = join(directory, name);
    writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
}

function runSetup(script, args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? ROOT,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    env: { ...process.env, ...options.env },
    timeout: 30_000,
  });
}

function output(result, expectedStatus = 0) {
  assert.equal(result.status, expectedStatus, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, result.stdout);
  return JSON.parse(lines[0]);
}

function errorOutput(result, code) {
  assert.equal(result.status, 1, result.stdout || result.stderr);
  assert.equal(result.stdout, "");
  const lines = result.stderr.trim().split("\n");
  assert.equal(lines.length, 1, result.stderr);
  const value = JSON.parse(lines[0]);
  assert.equal(value.error.code, code);
  assert.equal(typeof value.error.message, "string");
}

function appCommit(home) {
  return git(join(home, ".pm-skill", "app"), ["rev-parse", "HEAD"]);
}

function installArgs(source, home, extra = []) {
  return ["install", "--from", source, "--home", home, ...extra];
}

test("setup帮助、参数安全与单文件复制后仍可运行", (t) => {
  const copied = join(temporary(t, "pm-setup-copy-"), "独立 setup.js");
  cpSync(SETUP, copied);
  const help = runSetup(copied, ["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stderr, "");
  assert.match(help.stdout, /install/u);
  assert.match(help.stdout, /uninstall/u);

  for (const args of [["install", "--ref", "-bad"], ["install", "--from", "-bad"]]) {
    const result = runSetup(copied, args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(JSON.parse(result.stderr).error.code, "INVALID_ARGUMENT");
  }
});

test("安装选择数值最高正式标签，重复安装字节不变，更新会使用新版本注入器", (t) => {
  const { repo } = repository(t);
  const home = temporary(t, "pm-setup-home-");
  const bin = temporary(t, "pm-setup-bin-");
  fakeCli(bin, "claude");
  const env = { PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}` };

  const installed = output(runSetup(SETUP, installArgs(repo, home), { env }));
  assert.equal(installed.command, "install");
  assert.equal(installed.app.version, "0.10.0");
  assert.equal(readFileSync(join(home, ".synthetic-injection", "claude-code"), "utf8"), "0.10.0");
  const before = readFileSync(join(home, ".synthetic-injection", "claude-code"));

  const repeated = output(runSetup(SETUP, installArgs(repo, home), { env }));
  assert.equal(repeated.app.commit, installed.app.commit);
  assert.deepEqual(readFileSync(join(home, ".synthetic-injection", "claude-code")), before);

  commitVersion(repo, "0.11.0", { tag: "v0.11.0" });
  fakeCli(bin, "codex");
  const updated = output(runSetup(SETUP, ["update", "--from", repo, "--home", home], { env }));
  assert.equal(updated.app.version, "0.11.0");
  assert.equal(updated.app.previousCommit, installed.app.commit);
  assert.equal(readFileSync(join(home, ".synthetic-injection", "codex"), "utf8"), "0.11.0");
});

test("单宿主冲突返回退出码2且其余宿主继续注入", (t) => {
  const { repo } = repository(t);
  const home = temporary(t, "pm-setup-conflict-");
  const bin = temporary(t, "pm-setup-conflict-bin-");
  fakeCli(bin, "claude");
  fakeCli(bin, "codex");
  const env = {
    PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
    FAKE_INJECT_CONFLICT: "1",
  };
  const result = runSetup(SETUP, installArgs(repo, home), { env });
  const value = output(result, 2);
  assert.equal(value.hosts.find((host) => host.host === "codex").status, "conflict");
  assert.equal(readFileSync(join(home, ".synthetic-injection", "claude-code"), "utf8"), "0.10.0");
  assert.equal(existsSync(join(home, ".synthetic-injection", "codex")), false);
});

test("status只读报告应用版本、提交与宿主状态", (t) => {
  const { repo } = repository(t);
  const home = temporary(t, "pm-setup-status-");
  output(runSetup(SETUP, installArgs(repo, home)));
  const app = join(home, ".pm-skill", "app");
  const beforeHead = appCommit(home);
  const beforeFiles = readFileSync(join(app, "版本.txt"));

  const value = output(runSetup(SETUP, ["status", "--home", home]));
  assert.equal(value.command, "status");
  assert.equal(value.app.version, "0.10.0");
  assert.equal(value.app.commit, beforeHead);
  assert.ok(Array.isArray(value.hosts));
  assert.equal(appCommit(home), beforeHead);
  assert.deepEqual(readFileSync(join(app, "版本.txt")), beforeFiles);
});

test("卸载先撤销注入并删除干净受管应用，备份目录不删除", (t) => {
  const { repo } = repository(t);
  const home = temporary(t, "pm-setup-uninstall-");
  const bin = temporary(t, "pm-setup-uninstall-bin-");
  fakeCli(bin, "claude");
  const env = { PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}` };
  output(runSetup(SETUP, installArgs(repo, home), { env }));
  const backup = join(home, ".pm-skill", "backup", "保留");
  mkdirSync(backup, { recursive: true });
  writeFileSync(join(backup, "用户备份"), "不可删除");

  const removed = output(runSetup(SETUP, ["uninstall", "--home", home], { env }));
  assert.equal(removed.command, "uninstall");
  assert.equal(existsSync(join(home, ".pm-skill", "app")), false);
  assert.equal(existsSync(join(home, ".synthetic-injection", "claude-code")), false);
  assert.equal(readFileSync(join(backup, "用户备份"), "utf8"), "不可删除");
});

test("DIRTY与SOURCE_MISMATCH不改变提交和文件", (t) => {
  const first = repository(t, "pm-setup-source-a-");
  const second = repository(t, "pm-setup-source-b-");
  const home = temporary(t, "pm-setup-guard-");
  output(runSetup(SETUP, installArgs(first.repo, home)));
  const app = join(home, ".pm-skill", "app");
  const beforeCommit = appCommit(home);
  const versionBefore = readFileSync(join(app, "版本.txt"));

  writeFileSync(join(app, "用户改动.txt"), "保留");
  errorOutput(runSetup(SETUP, ["update", "--from", first.repo, "--home", home]), "DIRTY");
  assert.equal(appCommit(home), beforeCommit);
  assert.deepEqual(readFileSync(join(app, "版本.txt")), versionBefore);
  assert.equal(readFileSync(join(app, "用户改动.txt"), "utf8"), "保留");

  rmSync(join(app, "用户改动.txt"));
  errorOutput(runSetup(SETUP, ["update", "--from", second.repo, "--home", home]), "SOURCE_MISMATCH");
  assert.equal(appCommit(home), beforeCommit);
  assert.deepEqual(readFileSync(join(app, "版本.txt")), versionBefore);
});

test("INJECTOR_MISSING时更新回滚，新安装清除本次克隆", (t) => {
  const { repo, commits } = repository(t);
  const home = temporary(t, "pm-setup-missing-update-");
  output(runSetup(SETUP, installArgs(repo, home)));
  const beforeCommit = appCommit(home);
  const before = readFileSync(join(home, ".pm-skill", "app", "版本.txt"));
  errorOutput(runSetup(SETUP, ["update", "--from", repo, "--home", home, "--ref", "missing-injector"]), "INJECTOR_MISSING");
  assert.equal(appCommit(home), beforeCommit);
  assert.deepEqual(readFileSync(join(home, ".pm-skill", "app", "版本.txt")), before);

  const fresh = temporary(t, "pm-setup-missing-install-");
  errorOutput(runSetup(SETUP, installArgs(repo, fresh, ["--ref", commits.missing])), "INJECTOR_MISSING");
  assert.equal(existsSync(join(fresh, ".pm-skill", "app")), false);
  const manager = join(fresh, ".pm-skill");
  if (existsSync(manager)) assert.deepEqual(readdirSync(manager).filter((name) => name.includes("tmp")), []);
});

test("注入器整体崩溃时更新回滚旧提交", (t) => {
  const { repo } = repository(t);
  const home = temporary(t, "pm-setup-crash-");
  output(runSetup(SETUP, installArgs(repo, home)));
  const beforeCommit = appCommit(home);
  const before = readFileSync(join(home, ".pm-skill", "app", "版本.txt"));

  const result = runSetup(SETUP, ["update", "--from", repo, "--home", home, "--ref", "crashing-injector"]);
  assert.equal(result.status, 1);
  assert.equal(appCommit(home), beforeCommit);
  assert.deepEqual(readFileSync(join(home, ".pm-skill", "app", "版本.txt")), before);
});

test("dry-run在应用不存在时零写入并报告pending计划", (t) => {
  const { repo } = repository(t);
  const home = temporary(t, "pm-setup-dry-");
  const before = readdirSync(home);
  const result = output(runSetup(SETUP, installArgs(repo, home, ["--dry-run"])));
  assert.equal(result.dryRun, true);
  assert.equal(result.app.version, "0.10.0");
  assert.ok(result.hosts.every((host) => host.status === "pending" || host.status === "not-detected"));
  assert.deepEqual(readdirSync(home), before);
});

test("只卸载部分宿主时保留 app，全部撤销后才删除", (t) => {
  const { repo } = repository(t);
  const home = temporary(t, "pm-setup-partial-");
  const bin = temporary(t, "pm-setup-partial-bin-");
  for (const cli of ["claude", "codex"]) fakeCli(bin, cli);
  const env = { ...process.env, PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}` };
  output(runSetup(SETUP, installArgs(repo, home), { env }));
  output(runSetup(SETUP, ["uninstall", "--only", "codex", "--home", home], { env }));
  assert.equal(existsSync(join(home, ".pm-skill", "app")), true);
  output(runSetup(SETUP, ["uninstall", "--home", home], { env }));
  assert.equal(existsSync(join(home, ".pm-skill", "app")), false);
});

test("app 内有被忽略的 .pm 数据时拒绝卸载且不撤销注入", (t) => {
  const { repo } = repository(t);
  const home = temporary(t, "pm-setup-data-");
  output(runSetup(SETUP, installArgs(repo, home)));
  const app = join(home, ".pm-skill", "app");
  writeFileSync(join(app, ".git", "info", "exclude"), ".pm\n");
  mkdirSync(join(app, ".pm"));
  writeFileSync(join(app, ".pm", "project.sqlite"), "数据");
  const hosts = readFileSync(join(home, ".pm-skill", "hosts.json"), "utf8");
  errorOutput(runSetup(SETUP, ["uninstall", "--home", home]), "DIRTY");
  assert.equal(readFileSync(join(app, ".pm", "project.sqlite"), "utf8"), "数据");
  assert.equal(readFileSync(join(home, ".pm-skill", "hosts.json"), "utf8"), hosts);
});

test("未写 --from 的更新沿用安装时的来源", (t) => {
  const { repo } = repository(t);
  const home = temporary(t, "pm-setup-origin-");
  output(runSetup(SETUP, installArgs(repo, home)));
  const next = commitVersion(repo, "0.14.0", { tag: "v0.14.0" });
  output(runSetup(SETUP, ["update", "--home", home]));
  assert.equal(appCommit(home), next);
});

test("更新不覆盖被忽略的用户文件", (t) => {
  const { repo } = repository(t);
  const home = temporary(t, "pm-setup-ignored-");
  output(runSetup(SETUP, installArgs(repo, home)));
  const app = join(home, ".pm-skill", "app");
  writeFileSync(join(app, ".git", "info", "exclude"), "cache.txt\n");
  writeFileSync(join(app, "cache.txt"), "用户内容");
  const before = appCommit(home);
  writeFileSync(join(repo, "cache.txt"), "新版内容");
  commitVersion(repo, "0.15.0", { tag: "v0.15.0" });
  errorOutput(runSetup(SETUP, ["update", "--home", home]), "DIRTY");
  assert.equal(readFileSync(join(app, "cache.txt"), "utf8"), "用户内容");
  assert.equal(appCommit(home), before);
});

test(".pm-skill 是链接时拒绝安装", (t) => {
  const { repo } = repository(t);
  const home = temporary(t, "pm-setup-linkhome-");
  const outside = temporary(t, "pm-setup-linkhome-out-");
  symlinkSync(outside, join(home, ".pm-skill"), process.platform === "win32" ? "junction" : "dir");
  errorOutput(runSetup(SETUP, installArgs(repo, home)), "UNSAFE_PATH");
  assert.deepEqual(readdirSync(outside), []);
});

test("--ref 指定分支时更新到远端最新提交", (t) => {
  const { repo } = repository(t);
  git(repo, ["checkout", "--quiet", "-b", "试用"]);
  commitVersion(repo, "0.16.0");
  const home = temporary(t, "pm-setup-branch-");
  output(runSetup(SETUP, installArgs(repo, home, ["--ref", "试用"])));
  const next = commitVersion(repo, "0.16.1");
  output(runSetup(SETUP, ["update", "--ref", "试用", "--home", home]));
  assert.equal(appCommit(home), next);
});
