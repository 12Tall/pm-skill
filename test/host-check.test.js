import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { CAPABILITIES } from "../src/capabilities.js";
import { renderBootstrapBlock } from "../src/bootstrap-block.js";
import { check } from "../src/host-check-cli.js";

// 守卫（Claude Code、Antigravity）按设计拒绝Windows；依赖其hooks生成的用例在Windows上跳过。
const GUARD_UNSUPPORTED = process.platform === "win32" ? "守卫按设计不支持Windows（hooks返回UNSUPPORTED_PLATFORM）" : false;

const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "src/host-check-cli.js");
const ROLES_CLI = join(ROOT, "src/roles-cli.js");
const CLAUDE_GUARD = join(ROOT, "hosts/claude-code/compaction-guard.js");
const ANTIGRAVITY_GUARD = join(ROOT, "hosts/antigravity/compaction-guard.js");

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "pm-host-check-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function generated(guard, project) {
  const result = spawnSync(process.execPath, [guard, "hooks", "--project", project], {
    cwd: ROOT,
    encoding: "utf8",
    shell: false,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function byId(payload, id) {
  const found = payload.items.find((entry) => entry.id === id);
  assert.ok(found, id);
  return found;
}

function statusMap(payload) {
  return Object.fromEntries(payload.items.map(({ id, status }) => [id, status]));
}

function cli(args, env = process.env) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env,
  });
}

function snapshot(directory) {
  const output = {};
  const visit = (path, relative) => {
    for (const name of readdirSync(path).sort()) {
      const absolute = join(path, name);
      const child = relative ? `${relative}/${name}` : name;
      const metadata = statSync(absolute);
      if (metadata.isDirectory()) visit(absolute, child);
      else output[child] = {
        bytes: readFileSync(absolute).toString("base64"),
        mtimeMs: metadata.mtimeMs,
      };
    }
  };
  visit(directory, "");
  return output;
}

function tokenEstimate(text) {
  const chars = Array.from(text);
  const han = chars.filter((character) => {
    const point = character.codePointAt(0);
    return point >= 0x3400 && point <= 0x9fff;
  }).length;
  return han + Math.round((chars.length - han) / 3.5);
}

test("H1 generated Claude settings pass while an old-matcher install is different", { skip: GUARD_UNSUPPORTED }, async (t) => {
  const project = temporaryDirectory(t);
  const expected = generated(CLAUDE_GUARD, project);
  writeJson(join(project, ".claude/settings.json"), {
    hooks: { Stop: [{ hooks: [{ type: "command", command: "'other'" }] }] },
  });
  writeJson(join(project, ".claude/settings.local.json"), expected);

  const payload = await check({ project, host: "claude-code" });
  assert.equal(payload.ok, true);
  assert.deepEqual(statusMap(payload), {
    trigger70: "ok",
    "hook.PreCompact": "ok",
    "hook.Stop": "ok",
    "hook.SessionStart": "ok",
  });

  const shapedProject = temporaryDirectory(t);
  const otherSkill = join(shapedProject, "installed-skill/hosts/claude-code/compaction-guard.js");
  mkdirSync(dirname(otherSkill), { recursive: true });
  writeFileSync(otherSkill, "// existing guard path\n");
  const otherNode = join(shapedProject, "other-node/bin/node");
  mkdirSync(dirname(otherNode), { recursive: true });
  writeFileSync(otherNode, "");
  // 旧版安装形态：另一技能目录的守卫 + SessionStart 旧 matcher。
  // 在测试内由守卫生成后改写，不读开发者本机未入库的 .claude/settings.local.json（CI 中不存在）。
  const realShape = generated(CLAUDE_GUARD, shapedProject);
  for (const groups of Object.values(realShape.hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks) {
        const node = /^'([^']+)'/u.exec(hook.command)[1];
        hook.command = hook.command.split(CLAUDE_GUARD).join(otherSkill).split(`'${node}'`).join(`'${otherNode}'`);
      }
    }
  }
  realShape.hooks.SessionStart[0].matcher = "startup|clear";
  const commands = Object.values(realShape.hooks).flat().flatMap((group) => group.hooks.map((hook) => hook.command));
  assert.ok(commands.length === 3 && commands.every((command) => command.startsWith(`'${otherNode}' '${otherSkill}'`) && !command.includes(CLAUDE_GUARD)));
  writeJson(join(shapedProject, ".claude/settings.local.json"), realShape);
  const shaped = await check({ project: shapedProject, host: "claude-code" });
  assert.equal(shaped.ok, false);
  assert.deepEqual(shaped.items.map(({ status }) => status), ["ok", "ok", "ok", "different"]);
});

test("H2 Claude reports missing and different trigger and hook metadata", { skip: GUARD_UNSUPPORTED }, async (t) => {
  const absent = temporaryDirectory(t);
  const missing = await check({ project: absent, host: "claude-code" });
  assert.deepEqual(statusMap(missing), {
    trigger70: "missing",
    "hook.PreCompact": "missing",
    "hook.Stop": "missing",
    "hook.SessionStart": "missing",
  });

  const project = temporaryDirectory(t);
  const settings = generated(CLAUDE_GUARD, project);
  settings.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = "50";
  settings.hooks.SessionStart[0].matcher = "startup";
  delete settings.hooks.PreCompact[0].hooks[0].onFailure;
  delete settings.hooks.Stop;
  writeJson(join(project, ".claude/settings.local.json"), settings);
  const payload = await check({ project, host: "claude-code" });
  assert.deepEqual(statusMap(payload), {
    trigger70: "different",
    "hook.PreCompact": "different",
    "hook.Stop": "missing",
    "hook.SessionStart": "different",
  });
  for (const entry of payload.items) {
    assert.equal(entry.fix?.consent, "user");
    assert.match(entry.fix?.doc ?? "", /docs\/compaction-limit\.md#启用claude-code/u);
  }
});

test("H3 Claude local values win and malformed JSON yields unknown items", { skip: GUARD_UNSUPPORTED }, async (t) => {
  const project = temporaryDirectory(t);
  const expected = generated(CLAUDE_GUARD, project);
  writeJson(join(project, ".claude/settings.json"), {
    env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50" },
    hooks: expected.hooks,
  });
  writeJson(join(project, ".claude/settings.local.json"), {
    env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "70" },
  });
  const precedence = await check({ project, host: "claude-code" });
  assert.equal(byId(precedence, "trigger70").status, "ok");
  assert.equal(byId(precedence, "hook.PreCompact").status, "ok");

  writeFileSync(join(project, ".claude/settings.local.json"), "{bad json\n");
  const malformed = await check({ project, host: "claude-code" });
  assert.deepEqual(malformed.items.map(({ status }) => status), [
    "unknown",
    "unknown",
    "unknown",
    "unknown",
  ]);
  for (const entry of malformed.items) {
    assert.match(entry.detail, /settings\.local\.json/u);
  }
});

test("H4 Antigravity checks hook identity and launch environment", { skip: GUARD_UNSUPPORTED }, async (t) => {
  const project = temporaryDirectory(t);
  writeJson(join(project, ".agents/hooks.json"), generated(ANTIGRAVITY_GUARD, project));
  const ok = await check({
    project,
    host: "antigravity",
    environment: { AGY_CLI_AUTO_COMPACT_OVERRIDE: "70%" },
  });
  assert.equal(ok.ok, true);

  writeJson(join(project, ".agents/hooks.json"), {});
  const missing = await check({ project, host: "antigravity", environment: {} });
  assert.deepEqual(statusMap(missing), {
    "hook.PreInvocation": "missing",
    "hook.SessionStart": "missing",
    trigger70: "unknown",
  });

  writeJson(join(project, ".agents/hooks.json"), {
    "pm-compaction-limit": {
      PreInvocation: [{ type: "command", command: "'/bin/false' 'other.js' 'hook' '--project' 'elsewhere'" }],
    },
  });
  const different = await check({
    project,
    host: "antigravity",
    environment: { AGY_CLI_AUTO_COMPACT_OVERRIDE: "50%" },
  });
  assert.deepEqual(statusMap(different), {
    "hook.PreInvocation": "different",
    "hook.SessionStart": "missing",
    trigger70: "different",
  });
});

test("H5 pi checks extension, model overrides, MCP, and bootstrap", async (t) => {
  const project = temporaryDirectory(t);
  writeJson(join(project, ".pi/settings.json"), {
    extensions: [join(ROOT, "hosts/pi/compaction-guard.js")],
    compaction: { enabled: true, modelOverrides: { "a/b": { reserveTokens: 10 } } },
  });
  writeJson(join(project, ".pi/mcp.json"), {
    mcpServers: { "pm-skill": { command: process.execPath, args: [join(ROOT, "src/mcp-server.js")] } },
  });
  writeFileSync(join(project, "AGENTS.md"), renderBootstrapBlock());
  const present = await check({ project, host: "pi" });
  assert.deepEqual(statusMap(present), {
    extension: "ok",
    trigger70: "unknown",
    mcp: "ok",
    bootstrap: "ok",
  });
  assert.match(byId(present, "trigger70").detail, /configures 1 model/u);
  assert.match(byId(present, "trigger70").fix.command, /project-setup\.js/u);
  assert.match(byId(present, "trigger70").fix.command, /--write/u);

  writeJson(join(project, ".pi/settings.json"), { extensions: [], compaction: { enabled: false } });
  const disabled = await check({ project, host: "pi" });
  assert.equal(byId(disabled, "extension").status, "missing");
  assert.equal(byId(disabled, "trigger70").status, "different");
  assert.match(byId(disabled, "trigger70").detail, /compaction\.enabled is false/u);

  writeJson(join(project, ".pi/settings.json"), {
    extensions: [join(project, "missing/hosts/pi/compaction-guard.js")],
    compaction: { modelOverrides: {} },
  });
  const incomplete = await check({ project, host: "pi" });
  assert.equal(byId(incomplete, "extension").status, "different");
  assert.equal(byId(incomplete, "trigger70").status, "missing");

  writeJson(join(project, ".pi/mcp.json"), { mcpServers: { "pm-skill": { command: "missing", args: [] } } });
  writeFileSync(join(project, "AGENTS.md"), "<!-- pm-skill:bootstrap v1 begin -->\n");
  const different = await check({ project, host: "pi" });
  assert.equal(byId(different, "mcp").status, "different");
  assert.equal(byId(different, "bootstrap").status, "different");

  writeJson(join(project, ".pi/mcp.json"), {
    mcpServers: {
      "pm-skill": {
        command: process.execPath,
        args: [join(ROOT, "src/mcp-server.js")],
        enabled: false,
      },
    },
  });
  const mcpDisabled = await check({ project, host: "pi" });
  assert.equal(byId(mcpDisabled, "mcp").status, "different");
  assert.match(byId(mcpDisabled, "mcp").detail, /disabled/u);
});

test("H6 checks preserve file bytes, mtimes, and directory entries", async (t) => {
  const project = temporaryDirectory(t);
  writeJson(join(project, ".pi/settings.json"), {
    other: { preserved: true },
    extensions: [join(ROOT, "hosts/pi/compaction-guard.js")],
  });
  const before = snapshot(project);
  await check({ project, host: "pi" });
  const after = snapshot(project);
  assert.deepEqual(after, before);
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("H7 CLI, registry, role card, router step, and budget are exposed", () => {
  const help = cli(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.deepEqual(Object.keys(JSON.parse(help.stdout).commands), ["check"]);

  const project = mkdtempSync(join(tmpdir(), "pm-host-check-cli-"));
  try {
    for (const args of [
      [],
      ["unknown"],
      ["check"],
      ["check", "--project", project],
      ["check", "--project", project, "--host", "unknown"],
      ["check", "--project", project, "--host", "pi", "--host", "pi"],
      ["check", "--project", project, "--host", "pi", "--unknown", "x"],
      ["check", "--project", join(project, "missing"), "--host", "pi"],
    ]) {
      const result = cli(args);
      assert.equal(result.status, 1, args.join(" "));
      assert.equal(result.stdout, "");
      assert.equal(JSON.parse(result.stderr).error.code, "INVALID_ARGUMENT");
    }
    const ran = cli(["check", "--project", project, "--host", "pi"]);
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(JSON.parse(ran.stdout).ok, false);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }

  const capability = CAPABILITIES.find(({ id }) => id === "host.enforcement-check");
  assert.deepEqual(capability, {
    id: "host.enforcement-check",
    role: "dispatch",
    summary: "加载时只读检查本项目宿主的70%触发与压缩守卫是否已安装；缺失给出修复命令",
    effect: "read",
    consent: "none",
    entry: {
      path: "src/host-check-cli.js",
      command: "check",
      args: "--project ROOT --host claude-code|pi|antigravity",
    },
    mcp: "pm_host_check",
    doc: "docs/compaction-limit.md",
  });
  const card = spawnSync(process.execPath, [ROLES_CLI, "cap", "--id", "host.enforcement-check"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(card.status, 0, card.stderr);
  assert.match(JSON.parse(card.stdout).run, /host-check-cli\.js check --project ROOT/u);

  const skill = readFileSync(join(ROOT, "SKILL.md"), "utf8");
  assert.match(skill, /\| 6 \| `host\.enforcement-check` \| 缺失则报告，逐项请用户同意后安装 \|/u);
  assert.ok(skill.includes("3–6失败则说明原因后继续"));
  assert.ok(tokenEstimate(skill) <= 2600, tokenEstimate(skill));

  const role = readFileSync(join(ROOT, "roles/dispatch.md"), "utf8");
  assert.ok(role.includes("运行`host.enforcement-check`；缺失项先展示修复，用户同意才安装"));
});

test("H8 a project extension file that re-exports the pi guard counts as installed", async (t) => {
  const project = temporaryDirectory(t);
  const extensions = join(project, ".pi", "extensions");
  mkdirSync(extensions, { recursive: true });
  // The documented way this repository enables the guard (docs/compaction-limit.md).
  const guard = join(ROOT, "hosts", "pi", "compaction-guard.js");
  writeFileSync(join(extensions, "compaction-guard.js"), `export { default } from ${JSON.stringify(guard)};\n`);
  assert.equal(byId(await check({ project, host: "pi" }), "extension").status, "ok");

  writeFileSync(join(extensions, "compaction-guard.js"), 'export { default } from "../../nowhere/hosts/pi/compaction-guard.js";\n');
  assert.equal(byId(await check({ project, host: "pi" }), "extension").status, "different");

  const real = await check({ project: ROOT, host: "pi" });
  assert.equal(byId(real, "extension").status, "ok");
});

// —— 第1轮审查（T-110b）证实的缺陷：先写失败测试 ——

test("H9 失效的 node 路径不能判为已安装", { skip: GUARD_UNSUPPORTED }, async (t) => {
  const project = temporaryDirectory(t);
  const expected = generated(CLAUDE_GUARD, project);
  const text = JSON.stringify(expected).replaceAll(JSON.stringify(process.execPath).slice(1, -1), "/nonexistent/bin/node");
  writeJson(join(project, ".claude/settings.local.json"), JSON.parse(text));
  const payload = await check({ project, host: "claude-code" });
  assert.notEqual(byId(payload, "hook.PreCompact").status, "ok");
  assert.notEqual(byId(payload, "hook.Stop").status, "ok");
});

test("H10 注释里的守卫引用不算安装", async (t) => {
  const project = temporaryDirectory(t);
  const extensions = join(project, ".pi", "extensions");
  mkdirSync(extensions, { recursive: true });
  const guard = JSON.stringify(join(ROOT, "hosts", "pi", "compaction-guard.js"));
  writeFileSync(join(extensions, "a.js"), `// export { default } from ${guard};\n`);
  writeFileSync(join(extensions, "b.js"), `/*\nexport { default } from ${guard};\n*/\n`);
  assert.equal(byId(await check({ project, host: "pi" }), "extension").status, "missing");
});

test("H11 超过 64 KiB 的有效扩展文件仍可识别", async (t) => {
  const project = temporaryDirectory(t);
  const extensions = join(project, ".pi", "extensions");
  mkdirSync(extensions, { recursive: true });
  const guard = JSON.stringify(join(ROOT, "hosts", "pi", "compaction-guard.js"));
  writeFileSync(join(extensions, "big.js"), `export { default } from ${guard};\n// ${"x".repeat(70 * 1024)}\n`);
  assert.equal(byId(await check({ project, host: "pi" }), "extension").status, "ok");
});

test("H12 Windows 风格的转义反斜杠路径也能识别为守卫引用", async (t) => {
  const project = temporaryDirectory(t);
  const extensions = join(project, ".pi", "extensions");
  mkdirSync(extensions, { recursive: true });
  // 在 Linux 上该路径不存在，所以应识别为引用但目标不存在（different），而不是 missing。
  writeFileSync(join(extensions, "win.js"), 'export { default } from "C:\\\\skill\\\\hosts\\\\pi\\\\compaction-guard.js";\n');
  assert.equal(byId(await check({ project, host: "pi" }), "extension").status, "different");
});

test("H13 双引号内普通字符前的反斜杠按 POSIX 保留", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX 目录名含反斜杠");
    return;
  }
  const parent = temporaryDirectory(t);
  const project = join(parent, "a\\q");
  mkdirSync(project);
  const expected = generated(CLAUDE_GUARD, project);
  const quoted = JSON.stringify(expected).replaceAll(`'${project.replaceAll("\\", "\\\\")}'`, `\\"${project.replaceAll("\\", "\\\\")}\\"`);
  writeJson(join(project, ".claude/settings.local.json"), JSON.parse(quoted));
  assert.equal(byId(await check({ project, host: "claude-code" }), "hook.Stop").status, "ok");
});

test("H14 守卫无法生成期望配置时返回 unknown 而不是崩溃", async (t) => {
  const project = temporaryDirectory(t);
  const failing = () => {
    throw new Error("compaction guard is not supported on win32");
  };
  for (const host of ["claude-code", "antigravity"]) {
    const payload = await check({ project, host, generate: failing });
    assert.equal(payload.ok, false);
    const hooks = payload.items.filter((entry) => entry.id.startsWith("hook."));
    assert.ok(hooks.length > 0, host);
    assert.equal(hooks.every((entry) => entry.status === "unknown" && /win32/u.test(entry.detail)), true, host);
  }
});

// —— 第2轮审查（T-110b）证实的缺陷 ——

test("H15 字符串里的 // 或 /* 不会吞掉后面的有效导入", async (t) => {
  const guard = JSON.stringify(join(ROOT, "hosts", "pi", "compaction-guard.js"));
  for (const source of [
    `const marker = "//"; export { default } from ${guard};\n`,
    `const a = "/*";\nexport { default } from ${guard};\nconst b = "*/";\n`,
  ]) {
    const project = temporaryDirectory(t);
    const extensions = join(project, ".pi", "extensions");
    mkdirSync(extensions, { recursive: true });
    writeFileSync(join(extensions, "x.js"), source);
    assert.equal(byId(await check({ project, host: "pi" }), "extension").status, "ok", source);
  }
});

test("H16 按 JavaScript 规则解码字符串转义", async (t) => {
  const project = temporaryDirectory(t);
  const extensions = join(project, ".pi", "extensions");
  mkdirSync(extensions, { recursive: true });
  const guardDirectory = join(ROOT, "hosts", "pi").replaceAll("\\", "\\\\");
  writeFileSync(join(extensions, "u.js"), `export { default } from "${guardDirectory}/compaction${String.raw`-`}guard.js";\n`);
  assert.equal(byId(await check({ project, host: "pi" }), "extension").status, "ok");
  writeFileSync(join(extensions, "u.js"), `export { default } from "${guardDirectory}/compaction${String.raw`\x2d`}guard.js";\n`);
  assert.equal(byId(await check({ project, host: "pi" }), "extension").status, "ok");
});

// —— 第3轮审查（T-110b）证实的缺陷 ——

test("H17 行注释结束符、长空白与带前导零的码点转义", async (t) => {
  const guard = JSON.stringify(join(ROOT, "hosts", "pi", "compaction-guard.js"));
  const escapedGuard = guard.replace("compaction-guard.js", String.raw`compaction\u{000002d}guard.js`);
  const sources = [
    ...["\r", " ", " "].map((ending) => `// marker${ending}export { default } from ${guard};\n`),
    `export { default } from${" ".repeat(64)}${guard};\n`,
    `export { default } from ${escapedGuard};\n`,
  ];
  for (const source of sources) {
    const project = temporaryDirectory(t);
    const extensions = join(project, ".pi", "extensions");
    mkdirSync(extensions, { recursive: true });
    writeFileSync(join(extensions, "x.js"), source);
    assert.equal(byId(await check({ project, host: "pi" }), "extension").status, "ok", JSON.stringify(source.slice(0, 40)));
  }
});

// —— T-110c：Antigravity 增加 SessionStart 注入钩子后，检查器须逐个事件核对 ——

test("H18 Antigravity 旧配置只有 PreInvocation 时报告 hook.SessionStart 缺失", { skip: GUARD_UNSUPPORTED }, async (t) => {
  const project = temporaryDirectory(t);
  const expected = generated(ANTIGRAVITY_GUARD, project);
  assert.deepEqual(Object.keys(expected["pm-compaction-limit"]), ["PreInvocation", "SessionStart"]);
  const old = { "pm-compaction-limit": { PreInvocation: expected["pm-compaction-limit"].PreInvocation } };
  writeJson(join(project, ".agents/hooks.json"), old);
  const payload = await check({
    project,
    host: "antigravity",
    environment: { AGY_CLI_AUTO_COMPACT_OVERRIDE: "70%" },
  });
  assert.equal(payload.ok, false);
  assert.deepEqual(statusMap(payload), {
    "hook.PreInvocation": "ok",
    "hook.SessionStart": "missing",
    trigger70: "ok",
  });
  const sessionStart = payload.items.find((entry) => entry.id === "hook.SessionStart");
  assert.notEqual(sessionStart.fix, null);

  const failing = () => {
    throw new Error("compaction guard is not supported on win32");
  };
  const unavailable = await check({ project, host: "antigravity", generate: failing });
  assert.deepEqual(unavailable.items.map((entry) => entry.id), ["hook.PreInvocation", "hook.SessionStart", "trigger70"]);
});

// —— v0.4.3 发布验证（platform/windows）：Windows 上守卫按设计不支持，检查器须如实报 unknown 而不是误报 ——

test("H19 Windows 上守卫不支持时 Claude Code 与 Antigravity 各项均为 unknown", { skip: process.platform !== "win32" && "仅在Windows上运行" }, async (t) => {
  const project = temporaryDirectory(t);
  for (const [host, ids] of [
    ["claude-code", ["trigger70", "hook.PreCompact", "hook.Stop", "hook.SessionStart"]],
    ["antigravity", ["hook.PreInvocation", "hook.SessionStart", "trigger70"]],
  ]) {
    const payload = await check({ project, host, environment: {} });
    assert.equal(payload.ok, false, host);
    assert.deepEqual(payload.items.map((entry) => entry.id), ids, host);
    for (const entry of payload.items) {
      assert.equal(entry.status, "unknown", `${host} ${entry.id}`);
      assert.match(entry.detail, new RegExp(`^无法生成期望配置：cannot generate ${host} hook expectation`, "u"), `${host} ${entry.id}`);
      assert.notEqual(entry.fix, null, `${host} ${entry.id}`);
    }
  }
});
