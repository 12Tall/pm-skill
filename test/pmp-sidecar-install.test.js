import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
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

const ROOT = realpathSync(resolve(import.meta.dirname, ".."));
const GLOBAL_CLI = join(ROOT, "scripts/global.js");
const INSTALL_CLI = join(ROOT, "scripts/install.js");
const CLAUDE_MOD = join(ROOT, "hosts/claude-code/pmp");
const SUBMIT_CLI = join(ROOT, "src/pmp-submit.js");

function temporary(t, prefix = "pmp-sidecar-install-") {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 5 }));
  return path;
}

function json(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function snapshot(root) {
  if (!existsSync(root)) return [];
  const rows = [];
  const walk = (directory, relative = "") => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) rows.push([name, "link", readlinkSync(path)]);
      else if (entry.isDirectory()) { rows.push([name, "dir"]); walk(path, name); }
      else rows.push([name, "file", readFileSync(path, "utf8")]);
    }
  };
  walk(root);
  return rows;
}

function isolatedEnv(home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, PM_SKILL_USAGE_LOG: "0" };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  const config = join(home, ".gitconfig");
  writeFileSync(config, "");
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = config;
  return env;
}

function run(script, args, { env, cwd = ROOT } = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd, env: env ?? process.env, encoding: "utf8", windowsHide: true,
    timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
  });
}

function git(repository, args, env) {
  const result = spawnSync("git", ["-C", repository, ...args], { env, encoding: "utf8", timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function previousPmpTemplate() {
  return readFileSync(join(ROOT, "test/fixtures/pmp-skill-v0.12.0.md"), "utf8");
}

async function previousGeneratedPmpSkill(projectRoot) {
  await setupProject({ project: projectRoot, host: "codex", write: true });
  const generated = readFileSync(join(projectRoot, ".agents/skills/pmp/SKILL.md"), "utf8");
  const current = readFileSync(join(ROOT, "hosts/pmp/SKILL.md"), "utf8");
  assert.ok(generated.startsWith(current));
  return previousPmpTemplate() + generated.slice(current.length);
}

function commit(repository, env, message) {
  git(repository, ["add", "-A"], env);
  git(repository, ["-c", "user.name=旁路安装测试", "-c", "user.email=test@example.invalid", "commit", "-qm", message], env);
  return git(repository, ["rev-parse", "HEAD"], env);
}

function syntheticRepository(t) {
  const root = temporary(t, "pmp-sidecar-repository-");
  const home = join(root, "home");
  const repository = join(root, "repository");
  mkdirSync(home);
  mkdirSync(repository);
  const env = isolatedEnv(home);
  git(repository, ["init", "-q"], env);
  for (const relative of ["README.md", "SKILL.md", "package.json", "src/project-cli.js", "hosts/pmp/SKILL.md"]) {
    const target = join(repository, relative);
    mkdirSync(dirname(target), { recursive: true });
    if (relative === "hosts/pmp/SKILL.md") writeFileSync(target, previousPmpTemplate());
    else cpSync(join(ROOT, relative), target);
  }
  return { root, home, repository, env, oldRef: commit(repository, env, "旧版技能") };
}

test("仓库旁路入口布局与忽略规则已切换到三宿主钩子", () => {
  const ignored = readFileSync(join(ROOT, ".gitignore"), "utf8");
  assert.match(ignored, /^\.codex\/hooks\.json$/mu);
  assert.match(ignored, /^\.agents\/plugins\/$/mu);
  assert.equal(existsSync(join(ROOT, ".claude/commands/pmp.md")), false);
  for (const obsolete of [
    "hosts/claude-code/pmp-command.md",
    "hosts/codex/pmp-prompt.md",
    "hosts/antigravity/pmp-workflow.md",
  ]) assert.equal(existsSync(join(ROOT, obsolete)), false, obsolete);
});

test("Claude Code mod 模板完整且目录中没有 SKILL.md", () => {
  assert.equal(existsSync(join(CLAUDE_MOD, "SKILL.md")), false);
  assert.deepEqual(readdirSync(CLAUDE_MOD).sort(), [".claude-plugin", "hooks"]);
  assert.equal(json(join(CLAUDE_MOD, ".claude-plugin/plugin.json")).name, "pmp");
  assert.deepEqual(json(join(CLAUDE_MOD, "hooks/hooks.json")), { modules: ["./register.js"] });
  const source = readFileSync(join(CLAUDE_MOD, "hooks/register.js"), "utf8");
  assert.match(source, /session\.start/u);
  assert.match(source, /command\.run/u);
  assert.match(source, /immediate\s*:\s*true/u);
  assert.match(source, /\$\.plugin\.(?:root|name)/u);
  assert.doesNotMatch(source, /\$\.plugin(?!\.(?:root|name))/u);
  assert.match(source, /\$\.fs\.stat/u);
  assert.match(source, /\$\.process\.run/u);
  assert.doesNotMatch(source, /exec|shell\s*:\s*true/u);
});

// 假接口照抄 Claude Code 2.1.358 的 register(on) 形状，不提供其他注册方式。
async function loadClaudeMod({ skillRootFile, run }) {
  const { register } = await import(`${pathToFileURL(join(CLAUDE_MOD, "hooks/register.js")).href}?test=${Date.now()}-${Math.random()}`);
  assert.equal(typeof register, "function", "必须具名导出 register");
  const hooks = new Map();
  register((name, ...rest) => {
    hooks.set(name, { matcher: rest.length > 1 ? rest[0] : null, handler: rest.at(-1) });
  });
  const registered = [];
  const $ = {
    plugin: { root: CLAUDE_MOD, name: "pmp" },
    command: { async register(spec) { registered.push(spec); return { command: spec.name }; } },
    fs: {
      async stat(path) { return { realPath: realpathSync(path) }; },
      async read() {
        if (skillRootFile === undefined) throw new Error("ENOENT");
        return skillRootFile;
      },
    },
    process: { run },
  };
  return { $, hooks, registered };
}

test("Claude Code register.js 按真实接口注册立即命令并继续 session.start", async () => {
  const { $, hooks, registered } = await loadClaudeMod({ run: () => assert.fail("不应启动进程") });
  const event = { cwd: ROOT };
  const seen = [];
  const returned = await hooks.get("session.start").handler($, event, async (value) => { seen.push(value); return "继续"; });
  assert.equal(returned, "继续");
  assert.deepEqual(seen, [event]);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, "pmp");
  assert.equal(registered[0].immediate, true);
  assert.deepEqual(hooks.get("command.run").matcher, { command: "pmp" });
});

test("Claude Code command.run 经标准输入提交原话，不调用 next，失败时保留原话", async () => {
  const text = `加 "暗色" $(touch pwned)\n第二行`;
  for (const [skillRootFile, root] of [[undefined, ROOT], [JSON.stringify({ root: ROOT }), ROOT]]) {
    const calls = [];
    const { $, hooks } = await loadClaudeMod({
      skillRootFile,
      run: async (argv, init) => {
        calls.push({ argv, init });
        return { exitCode: 0, stdout: '{"text":"已旁路录入 P-1"}\n', stderr: "" };
      },
    });
    const result = await hooks.get("command.run").handler($, { command: "pmp", args: text }, () => assert.fail("不应转给模型"));
    assert.deepEqual(result, { text: "已旁路录入 P-1", isTextDisplayOnly: true });
    assert.equal(resolve(calls[0].argv[1]), join(root, "src", "pmp-submit.js"));
    assert.deepEqual(calls[0].argv.slice(2), ["--host", "claude-code"]);
    assert.equal(calls[0].argv.some((part) => part.includes("暗色")), false);
    assert.equal(JSON.parse(calls[0].init.stdin).prompt, `/pmp ${text}`);
  }
  for (const run of [async () => { throw new Error("启动失败"); }, async () => ({ exitCode: 1, stdout: "", stderr: "x" })]) {
    const { $, hooks } = await loadClaudeMod({ run });
    const result = await hooks.get("command.run").handler($, { command: "pmp", args: text }, () => assert.fail("不应转给模型"));
    assert.match(result.text, /旁路录入失败/u);
    assert.ok(result.text.includes(text));
    assert.equal(result.isTextDisplayOnly, true);
  }
});

test("本仓库自身不带也不安装 /pmp 开发版入口，只用全局正式版", async () => {
  for (const path of [".claude/skills/pmp", ".claude/commands/pmp.md", ".pi/extensions/pmp.js"]) {
    assert.equal(existsSync(join(ROOT, path)), false, path);
  }
  for (const host of ["claude-code", "codex", "antigravity"]) {
    const preview = await setupProject({ project: ROOT, host });
    assert.equal(preview.files.pmpSkill.status, "not-applicable", host);
    assert.equal(preview.pmpHooks.status, "not-applicable", host);
  }
  const pi = await setupProject({ project: ROOT, host: "pi", skipModels: true });
  assert.doesNotMatch(JSON.stringify(pi.files.piSettings.content.extensions ?? []), /pmp-extension/u);
});

test("四宿主项目安装预览零写入、写入幂等", async (t) => {
  for (const host of ["codex", "antigravity", "claude-code", "pi"]) {
    await t.test(host, async (t) => {
      const root = temporary(t, `pmp-sidecar-${host}-`);
      const before = snapshot(root);
      const options = { project: root, host, ...(host === "pi" && { skipModels: true }) };
      const preview = await setupProject(options);
      assert.equal(preview.write, false);
      assert.equal(preview.written, false);
      assert.deepEqual(snapshot(root), before);
      const first = await setupProject({ ...options, write: true });
      assert.equal(first.written, true);
      const installed = snapshot(root);
      const second = await setupProject({ ...options, write: true });
      assert.equal(second.written, false);
      assert.deepEqual(snapshot(root), installed);
    });
  }
});

test("Claude Code 项目安装写入 mod 副本和外部 skill-root", async (t) => {
  const external = temporary(t, "pmp-sidecar-claude-project-");
  await setupProject({ project: external, host: "claude-code", write: true });
  const target = join(external, ".claude/skills/pmp");
  assert.equal(existsSync(join(target, "SKILL.md")), false);
  assert.deepEqual(json(join(target, ".claude-plugin/plugin.json")), json(join(CLAUDE_MOD, ".claude-plugin/plugin.json")));
  assert.deepEqual(json(join(target, "hooks/hooks.json")), json(join(CLAUDE_MOD, "hooks/hooks.json")));
  assert.equal(json(join(target, "skill-root.json")).root, ROOT);
});

test("Claude Code 自动移除未改旧模板，用户改过的旧 SKILL.md 报冲突", async (t) => {
  for (const modified of [false, true]) {
    const root = temporary(t, `pmp-sidecar-claude-legacy-${modified}-`);
    const oldGenerated = await previousGeneratedPmpSkill(root);
    const legacy = join(root, ".claude/skills/pmp/SKILL.md");
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, modified ? "用户改过\n" : oldGenerated);
    if (modified) {
      await assert.rejects(setupProject({ project: root, host: "claude-code", write: true }), { code: "CONFLICT" });
      assert.equal(readFileSync(legacy, "utf8"), "用户改过\n");
    } else {
      await setupProject({ project: root, host: "claude-code", write: true });
      assert.equal(existsSync(legacy), false);
      assert.equal(existsSync(join(root, ".claude/skills/pmp/hooks/register.js")), true);
    }
  }
});

test("Codex 合并 UserPromptSubmit 钩子并保留用户钩子，重复执行不重复", async (t) => {
  const root = temporary(t, "pmp-sidecar-codex-hooks-");
  const path = join(root, ".codex/hooks.json");
  mkdirSync(dirname(path), { recursive: true });
  const userHook = { type: "command", command: "echo keep", timeout: 3 };
  writeFileSync(path, `${JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [userHook] }], Stop: [{ hooks: [userHook] }] }, keep: true })}\n`);
  const result = await setupProject({ project: root, host: "codex", write: true });
  if (process.platform === "win32") {
    assert.equal(result.pmpHooks.status, "unsupported");
    return;
  }
  const installed = json(path);
  assert.equal(installed.keep, true);
  assert.deepEqual(installed.hooks.Stop, [{ hooks: [userHook] }]);
  const submitHooks = installed.hooks.UserPromptSubmit.flatMap(({ hooks }) => hooks);
  assert.ok(submitHooks.some(({ command }) => command === "echo keep"));
  const managed = submitHooks.filter(({ command }) => command.includes(SUBMIT_CLI));
  assert.equal(managed.length, 1);
  assert.equal(managed[0].timeout, 15);
  assert.match(managed[0].command, /['"]?--host['"]?\s+['"]?codex['"]?/u);
  assert.ok(result.notices.some((notice) => notice.includes("/hooks") && notice.includes("信任")));
  await setupProject({ project: root, host: "codex", write: true });
  const again = json(path).hooks.UserPromptSubmit.flatMap(({ hooks }) => hooks).filter(({ command }) => command.includes(SUBMIT_CLI));
  assert.equal(again.length, 1);
});

test("Antigravity 安装标准插件且命令参数不经 shell", async (t) => {
  const root = temporary(t, "pmp-sidecar-agy-plugin-");
  const result = await setupProject({ project: root, host: "antigravity", write: true });
  if (process.platform === "win32" && result.pmpHooks?.status === "unsupported") return;
  const plugin = join(root, ".agents/plugins/pmp");
  const manifest = json(join(plugin, "plugin.json"));
  assert.equal(manifest.$schema, "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json");
  assert.equal(manifest.name, "pmp");
  assert.equal(typeof manifest.version, "string");
  assert.equal(typeof manifest.description, "string");
  assert.deepEqual(Object.keys(manifest).sort(), ["$schema", "description", "name", "version"]);
  const hooks = json(join(plugin, "hooks.json"));
  assert.equal(hooks.$schema, "https://agent-plugins.org/schemas/1.1.0/hooks.schema.json");
  const hook = hooks.hooks.UserPromptSubmit[0];
  assert.equal(hook.command, "node");
  assert.deepEqual(hook.args, [SUBMIT_CLI, "--host", "antigravity", "--project", root]);
});

test("项目安装拒绝经软链接父目录写出项目", async (t) => {
  const root = temporary(t, "pmp-sidecar-link-project-");
  const outside = temporary(t, "pmp-sidecar-link-outside-");
  mkdirSync(join(root, ".agents"));
  symlinkSync(outside, join(root, ".agents/plugins"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(setupProject({ project: root, host: "antigravity", write: true }), { code: "UNSAFE_PATH" });
  assert.deepEqual(readdirSync(outside), []);
});

test("受管 Claude 旧链接升级到 mod，手工旧链接保持原样并报冲突", (t) => {
  const fx = syntheticRepository(t);
  const destination = join(fx.home, ".claude/skills/pm-skill");
  const pmp = join(fx.home, ".claude/skills/pmp");
  mkdirSync(dirname(destination), { recursive: true });
  const installArgs = ["install", "--ref", fx.oldRef, "--to", destination, "--from", fx.repository];
  const installedOld = run(INSTALL_CLI, installArgs, { env: fx.env });
  assert.equal(installedOld.status, 0, installedOld.stderr || installedOld.stdout);
  assert.equal(realpathSync.native(pmp), realpathSync.native(join(destination, "hosts/pmp")));

  cpSync(CLAUDE_MOD, join(fx.repository, "hosts/claude-code/pmp"), { recursive: true });
  const newRef = commit(fx.repository, fx.env, "加入 Claude mod");
  const updated = run(INSTALL_CLI, ["update", "--ref", newRef, "--to", destination, "--from", fx.repository], { env: fx.env });
  assert.equal(updated.status, 0, updated.stderr);
  assert.equal(realpathSync.native(pmp), realpathSync.native(join(destination, "hosts/claude-code/pmp")));

  const manualHome = temporary(t, "pmp-sidecar-manual-link-");
  const manualEnv = isolatedEnv(manualHome);
  const manual = join(manualHome, ".claude/skills/pmp");
  mkdirSync(dirname(manual), { recursive: true });
  symlinkSync(join(ROOT, "hosts/pmp"), manual, process.platform === "win32" ? "junction" : "dir");
  const refused = run(GLOBAL_CLI, ["install", "--host", "claude-code", "--write"], { env: manualEnv });
  const report = `${refused.stdout}\n${refused.stderr}`;
  assert.match(report, /conflict|冲突/iu);
  assert.equal(realpathSync.native(manual), realpathSync.native(join(ROOT, "hosts/pmp")));
});

test("旧版或换了位置的受管入口可升级，不报冲突", async (t) => {
  for (const host of ["codex", "antigravity"]) {
    const root = temporary(t, `pmp-sidecar-upgrade-${host}-`);
    const skill = join(root, ".agents/skills/pmp/SKILL.md");
    mkdirSync(dirname(skill), { recursive: true });
    writeFileSync(skill, await previousGeneratedPmpSkill(root));
    await setupProject({ project: root, host, write: true });
    assert.match(readFileSync(skill, "utf8"), /提交钩子未启用时的退路/u);
  }
  const root = temporary(t, "pmp-sidecar-upgrade-claude-");
  await setupProject({ project: root, host: "claude-code", write: true });
  const mod = join(root, ".claude/skills/pmp");
  writeFileSync(join(mod, "skill-root.json"), JSON.stringify({ root: "/旧位置" }));
  writeFileSync(join(mod, "hooks/register.js"), "// 旧版\n");
  await setupProject({ project: root, host: "claude-code", write: true });
  assert.equal(json(join(mod, "skill-root.json")).root, ROOT);
  assert.equal(readFileSync(join(mod, "hooks/register.js"), "utf8"), readFileSync(join(CLAUDE_MOD, "hooks/register.js"), "utf8"));
});

test("Antigravity 的 hooks 仍返回压缩守卫，/pmp 插件单列为 pmpHooks", { skip: process.platform === "win32" }, async (t) => {
  const root = temporary(t, "pmp-sidecar-agy-guard-");
  const result = await setupProject({ project: root, host: "antigravity", write: true });
  assert.equal(result.hooks.path, join(realpathSync(root), ".agents/hooks.json"));
  assert.ok(existsSync(result.hooks.path));
  assert.equal(result.pmpHooks.path, join(realpathSync(root), ".agents/plugins/pmp/hooks.json"));
});

test("用户在受管钩子文件中追加的内容不会被覆盖或误删", { skip: process.platform === "win32" }, async (t) => {
  const agy = temporary(t, "pmp-sidecar-agy-user-");
  await setupProject({ project: agy, host: "antigravity", write: true });
  const agyPath = join(agy, ".agents/plugins/pmp/hooks.json");
  const edited = json(agyPath);
  edited.hooks.UserPromptSubmit.push({ command: "my-hook", args: [] });
  writeFileSync(agyPath, JSON.stringify(edited));
  const before = readFileSync(agyPath, "utf8");
  await assert.rejects(setupProject({ project: agy, host: "antigravity", write: true }), { code: "CONFLICT" });
  assert.equal(readFileSync(agyPath, "utf8"), before);

  const moved = json(agyPath);
  moved.hooks.UserPromptSubmit = [{ command: "node", args: ["/旧位置/src/pmp-submit.js", "--host", "antigravity", "--project", agy] }];
  writeFileSync(agyPath, JSON.stringify(moved));
  await setupProject({ project: agy, host: "antigravity", write: true });
  assert.equal(json(agyPath).hooks.UserPromptSubmit[0].args[0], SUBMIT_CLI);

  const codex = temporary(t, "pmp-sidecar-codex-user-");
  const codexPath = join(codex, ".codex/hooks.json");
  mkdirSync(dirname(codexPath), { recursive: true });
  const audit = { type: "command", command: "node /opt/audit.js /repo/src/pmp-submit.js" };
  const old = { type: "command", command: "'/old/node' '/old/src/pmp-submit.js' '--host' 'codex' '--project' '/old'" };
  writeFileSync(codexPath, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [audit, old] }] } }));
  await setupProject({ project: codex, host: "codex", write: true });
  const commands = json(codexPath).hooks.UserPromptSubmit.flatMap(({ hooks }) => hooks.map(({ command }) => command));
  assert.ok(commands.includes(audit.command));
  assert.equal(commands.includes(old.command), false);
  assert.equal(commands.length, 2);
});

test("standalone 更新遇到手工旧链接时报冲突，不改安装也不改链接", (t) => {
  const fx = syntheticRepository(t);
  const destination = join(fx.home, ".claude/skills/pm-skill");
  const link = join(fx.home, ".claude/skills/pmp");
  mkdirSync(dirname(destination), { recursive: true });
  const cli = (...args) => spawnSync(process.execPath, [join(ROOT, "scripts/install.js"), ...args, "--to", destination], {
    encoding: "utf8", env: fx.env, timeout: 30_000,
  });
  const installed = cli("install", "--ref", fx.oldRef, "--from", fx.repository);
  assert.equal(installed.status, 0, installed.stderr);
  rmSync(`${destination}.pmp.json`);
  cpSync(CLAUDE_MOD, join(fx.repository, "hosts/claude-code/pmp"), { recursive: true });
  const next = commit(fx.repository, fx.env, "加入 mod");
  const updated = cli("update", "--ref", next, "--from", fx.repository);
  assert.equal(updated.status, 1, updated.stdout);
  assert.match(updated.stderr, /PMP_TARGET_CONFLICT/u);
  assert.equal(realpathSync(link), realpathSync(join(destination, "hosts/pmp")));
  assert.equal(existsSync(join(destination, "hosts/claude-code/pmp")), false);
});

test("可执行程序不是 node 的用户钩子不算受管", { skip: process.platform === "win32" }, async (t) => {
  const codex = temporary(t, "pmp-sidecar-codex-wrapper-");
  const codexPath = join(codex, ".codex/hooks.json");
  mkdirSync(dirname(codexPath), { recursive: true });
  const own = [
    "echo /tmp/src/pmp-submit.js --host codex --project /tmp/demo",
    "node /opt/pm/src/pmp-submit.js --host codex --project /tmp/project;/opt/user-hook",
  ];
  writeFileSync(codexPath, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: own.map((command) => ({ type: "command", command })) }] } }));
  await setupProject({ project: codex, host: "codex", write: true });
  const commands = json(codexPath).hooks.UserPromptSubmit.flatMap(({ hooks }) => hooks.map((hook) => hook.command));
  assert.deepEqual(commands.slice(0, 2), own);
  assert.equal(commands.length, 3);

  const agy = temporary(t, "pmp-sidecar-agy-wrapper-");
  await setupProject({ project: agy, host: "antigravity", write: true });
  const agyPath = join(agy, ".agents/plugins/pmp/hooks.json");
  const edited = json(agyPath);
  edited.hooks.UserPromptSubmit[0].command = "my-node";
  writeFileSync(agyPath, JSON.stringify(edited));
  await assert.rejects(setupProject({ project: agy, host: "antigravity", write: true }), { code: "CONFLICT" });
  assert.equal(json(agyPath).hooks.UserPromptSubmit[0].command, "my-node");
});
