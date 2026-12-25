import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { setupProject } from "../src/project-setup-cli.js";

const ROOT = resolve(import.meta.dirname, "..");
const GLOBAL_CLI = join(ROOT, "scripts/global.js");
const INSTALL_CLI = join(ROOT, "scripts/install.js");
const PMP_TEMPLATE = join(ROOT, "hosts/pmp/SKILL.md");
const CLAUDE_PMP_TEMPLATE = join(ROOT, "hosts/claude-code/pmp");

function temporaryDirectory(t, prefix) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function cleanGitEnvironment(home) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  const config = join(home, ".gitconfig");
  writeFileSync(config, "");
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: config,
  };
}

function run(script, args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? ROOT,
    env: { ...process.env, PM_SKILL_USAGE_LOG: "0", ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function git(repository, args, env) {
  const result = spawnSync("git", ["-C", repository, ...args], {
    env,
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function commit(repository, env) {
  git(repository, ["add", "-A"], env);
  git(repository, [
    "-c", "user.name=PMP Install Test",
    "-c", "user.email=pmp-install@example.invalid",
    "commit", "-qm", "合成技能",
  ], env);
  return git(repository, ["rev-parse", "HEAD"], env);
}

function assertPmpLink(path, expectedTarget, { skill = true } = {}) {
  assert.equal(lstatSync(path).isSymbolicLink(), true);
  assert.equal(realpathSync.native(path), realpathSync.native(expectedTarget));
  if (skill) {
    assert.equal(
      readFileSync(join(path, "SKILL.md"), "utf8"),
      readFileSync(PMP_TEMPLATE, "utf8"),
    );
  } else {
    assert.equal(existsSync(join(path, "SKILL.md")), false);
    assert.equal(existsSync(join(path, "hooks/register.js")), true);
  }
}

function makeSyntheticRepository(t) {
  const root = temporaryDirectory(t, "pm-pmp-git-");
  const home = join(root, "home");
  const repository = join(root, "repository");
  mkdirSync(home);
  mkdirSync(repository);
  const env = cleanGitEnvironment(home);
  git(repository, ["init", "-q"], env);
  const tracked = [
    "README.md",
    "SKILL.md",
    "package.json",
    "src/project-cli.js",
    "hosts/pmp/SKILL.md",
  ];
  for (const relative of tracked) {
    const source = join(ROOT, relative);
    const target = join(repository, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(source));
  }
  return { root, home, repository, env, ref: commit(repository, env) };
}

test("PMP 模板是安装测试的唯一内容来源", () => {
  const template = readFileSync(PMP_TEMPLATE, "utf8");
  assert.ok(template.includes("name: pmp"));
  assert.ok(template.length > 0);
});

test("全局安装预览、写入与幂等会登记同级 pmp 技能", (t) => {
  const home = temporaryDirectory(t, "pm-pmp-global-");
  const env = cleanGitEnvironment(home);
  const skill = join(home, ".codex", "skills", "pm-skill");
  const pmp = join(home, ".codex", "skills", "pmp");

  const preview = run(GLOBAL_CLI, ["install", "--host", "codex"], { env });
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(existsSync(skill), false);
  assert.equal(existsSync(pmp), false);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const installed = run(GLOBAL_CLI, ["install", "--host", "codex", "--write"], { env });
    assert.equal(installed.status, 0, installed.stderr);
    assert.equal(realpathSync.native(skill), realpathSync.native(ROOT));
    assertPmpLink(pmp, join(ROOT, "hosts/pmp"));
  }
});

test("全局安装拒绝覆盖 pmp 冲突，回滚只撤销受管登记", (t) => {
  const home = temporaryDirectory(t, "pm-pmp-global-safe-");
  const env = cleanGitEnvironment(home);
  const skill = join(home, ".claude", "skills", "pm-skill");
  const pmp = join(home, ".claude", "skills", "pmp");
  mkdirSync(dirname(pmp), { recursive: true });
  writeFileSync(pmp, "用户文件\n");

  const refused = run(GLOBAL_CLI, ["install", "--host", "claude-code", "--write"], { env });
  assert.equal(refused.status, 1, refused.stdout);
  assert.equal(readFileSync(pmp, "utf8"), "用户文件\n");
  assert.equal(existsSync(skill), false);

  rmSync(pmp);
  assert.equal(run(GLOBAL_CLI, ["install", "--host", "claude-code", "--write"], { env }).status, 0);
  assertPmpLink(pmp, CLAUDE_PMP_TEMPLATE, { skill: false });
  assert.equal(run(GLOBAL_CLI, ["rollback", "--host", "claude-code"], { env }).status, 0);
  assert.equal(existsSync(skill), true);
  assert.equal(existsSync(pmp), true);
  assert.equal(run(GLOBAL_CLI, ["rollback", "--host", "claude-code", "--write"], { env }).status, 0);
  assert.equal(existsSync(skill), false);
  assert.equal(existsSync(pmp), false);
});

test("独立 Git 安装在标准技能路径登记 pmp，冲突时不覆盖且回滚安全", (t) => {
  const fixture = makeSyntheticRepository(t);
  const destination = join(fixture.home, ".agents", "skills", "pm-skill");
  const pmp = join(fixture.home, ".agents", "skills", "pmp");
  mkdirSync(dirname(pmp), { recursive: true });
  writeFileSync(pmp, "保留\n");
  const args = ["install", "--ref", fixture.ref, "--to", destination, "--from", fixture.repository];

  const refused = run(INSTALL_CLI, args, { env: fixture.env });
  assert.equal(refused.status, 1, refused.stdout);
  assert.equal(readFileSync(pmp, "utf8"), "保留\n");
  assert.equal(existsSync(destination), false);

  rmSync(pmp);
  const installed = run(INSTALL_CLI, args, { env: fixture.env });
  assert.equal(installed.status, 0, installed.stderr);
  assertPmpLink(pmp, join(destination, "hosts/pmp"));

  const rollback = () => run(INSTALL_CLI, ["rollback", "--to", destination], { env: fixture.env });
  assert.match(rollback().stderr, /NO_PREVIOUS/);
  assertPmpLink(pmp, join(destination, "hosts/pmp"));
  rmSync(join(fixture.repository, "hosts/pmp/SKILL.md"));
  const withoutPmp = commit(fixture.repository, fixture.env);
  const update = run(INSTALL_CLI, ["update", "--ref", withoutPmp, "--to", destination, "--from", fixture.repository], { env: fixture.env });
  assert.equal(update.status, 0, update.stderr);
  assert.throws(() => lstatSync(pmp), { code: "ENOENT" });
  assert.equal(rollback().status, 0);
  assertPmpLink(pmp, join(destination, "hosts/pmp"));
  assert.equal(rollback().status, 0);
  assert.throws(() => lstatSync(pmp), { code: "ENOENT" });
});

test("共享安装回滚保留已有的同源手工链接", (t) => {
  const home = temporaryDirectory(t, "pm-pmp-manual-");
  const env = cleanGitEnvironment(home);
  const pmp = join(home, ".agents", "skills", "pmp");
  mkdirSync(dirname(pmp), { recursive: true });
  symlinkSync(join(ROOT, "hosts/pmp"), pmp, process.platform === "win32" ? "junction" : "dir");
  for (const action of ["install", "rollback"]) {
    const result = run(GLOBAL_CLI, [action, "--host", "agents", "--write"], { env });
    assert.equal(result.status, 0, result.stderr);
    assertPmpLink(pmp, join(ROOT, "hosts/pmp"));
  }
});

test("四个宿主接入同一项目可重复执行且共享入口", async (t) => {
  const project = temporaryDirectory(t, "pm-pmp-all-");
  for (const write of [true, false]) {
    for (const host of ["codex", "antigravity", "claude-code", "pi"]) {
      const result = await setupProject({ project, host, write: true, ...(host === "pi" && { skipModels: true }) });
      if (!write) assert.equal(result.written, false, host);
    }
  }
  const agentsSkill = join(project, ".agents/skills/pmp/SKILL.md");
  assert.ok(readFileSync(agentsSkill, "utf8").startsWith(readFileSync(PMP_TEMPLATE, "utf8")));
  const claudeMod = join(project, ".claude/skills/pmp");
  assert.equal(existsSync(join(claudeMod, "SKILL.md")), false);
  assert.equal(existsSync(join(claudeMod, ".claude-plugin/plugin.json")), true);
  assert.equal(existsSync(join(claudeMod, "hooks/register.js")), true);
});

test("项目安装按宿主写入真实 PMP 模板，预览零写入且重复执行幂等", async (t) => {
  const template = readFileSync(PMP_TEMPLATE, "utf8");
  for (const [host, relative] of [
    ["codex", ".agents/skills/pmp/SKILL.md"],
    ["antigravity", ".agents/skills/pmp/SKILL.md"],
  ]) {
    const project = temporaryDirectory(t, `pm-pmp-project-${host}-`);
    const target = join(project, ...relative.split("/"));
    const preview = await setupProject({ project, host });
    assert.equal(preview.write, false);
    assert.equal(existsSync(target), false);

    const written = await setupProject({ project, host, write: true });
    const content = readFileSync(target, "utf8");
    assert.ok(content.startsWith(template));
    assert.equal(written.written, true);

    const again = await setupProject({ project, host, write: true });
    assert.equal(readFileSync(target, "utf8"), content);
    assert.equal(again.written, false);
  }

  const project = temporaryDirectory(t, "pm-pmp-project-claude-code-");
  const target = join(project, ".claude/skills/pmp");
  const preview = await setupProject({ project, host: "claude-code" });
  assert.equal(preview.write, false);
  assert.equal(existsSync(target), false);
  const written = await setupProject({ project, host: "claude-code", write: true });
  assert.equal(written.written, true);
  assert.equal(existsSync(join(target, "SKILL.md")), false);
  assert.equal(existsSync(join(target, "hooks/register.js")), true);
  assert.equal((await setupProject({ project, host: "claude-code", write: true })).written, false);
});

test("项目安装拒绝覆盖已有不同 PMP 技能", async (t) => {
  const project = temporaryDirectory(t, "pm-pmp-project-conflict-");
  const target = join(project, ".agents", "skills", "pmp", "SKILL.md");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, "用户技能\n");

  await assert.rejects(
    setupProject({ project, host: "codex", write: true }),
    (error) => typeof error?.code === "string",
  );
  assert.equal(readFileSync(target, "utf8"), "用户技能\n");
});

test("项目接入不会遮住 Claude Code 的自定义同名命令", async (t) => {
  const project = temporaryDirectory(t, "pm-pmp-claude-");
  const command = join(project, ".claude", "commands", "pmp.md");
  mkdirSync(dirname(command), { recursive: true });
  writeFileSync(command, "保留用户命令");
  await assert.rejects(setupProject({ project, host: "claude-code", write: true }), { code: "CONFLICT" });
  assert.equal(existsSync(join(project, "CLAUDE.md")), false);
  assert.equal(readFileSync(command, "utf8"), "保留用户命令");
});

test("拒绝经软链接父目录将项目入口写到仓库外", async (t) => {
  const project = temporaryDirectory(t, "pm-pmp-link-");
  const outside = temporaryDirectory(t, "pm-pmp-outside-");
  mkdirSync(join(project, ".agents"));
  symlinkSync(outside, join(project, ".agents", "skills"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(setupProject({ project, host: "codex", write: true }), { code: "UNSAFE_PATH" });
  assert.equal(existsSync(join(outside, "pmp")), false);
});

for (const method of ["fsyncSync", "closeSync"]) test(`管理记录 ${method} 失败不会留下阻止安装重试的残件`, (t) => {
  const fx = makeSyntheticRepository(t);
  const destination = join(fx.home, ".codex", "skills", "pm-skill");
  mkdirSync(dirname(destination), { recursive: true });
  const preload = join(fx.root, "io-error.mjs");
  writeFileSync(preload, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const { openSync, fsyncSync, closeSync } = fs;
    let record;
    fs.openSync = (path, ...rest) => {
      const fd = openSync(path, ...rest);
      if (String(path).endsWith(".pmp.json")) record = fd;
      return fd;
    };
    fs.fsyncSync = (fd) => {
      if (fd === record) throw new Error("合成落盘失败");
      return fsyncSync(fd);
    };
    if ("${method}" === "closeSync") {
      fs.fsyncSync = fsyncSync;
      fs.closeSync = (fd) => {
        closeSync(fd);
        if (fd === record) throw new Error("合成关闭失败");
      };
    }
    syncBuiltinESMExports();
  `);
  const args = ["install", "--ref", fx.ref, "--to", destination, "--from", fx.repository];
  const failure = run("--import", [pathToFileURL(preload).href, INSTALL_CLI, ...args], { env: fx.env });
  assert.equal(failure.status, 1, failure.stdout);
  assert.equal(existsSync(destination + ".pmp.json"), false);
  const retry = run(INSTALL_CLI, args, { env: fx.env });
  assert.equal(retry.status, 0, retry.stderr);
});
