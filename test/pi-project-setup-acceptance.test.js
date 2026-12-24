import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { assertPosixMode, SYMLINK_SKIP } from "./fs-capabilities.js";
import {
  BOOTSTRAP_BEGIN,
  BOOTSTRAP_END,
  BOOTSTRAP_VERSION,
  inspectBootstrapBlock,
  renderBootstrapBlock,
} from "../src/bootstrap-block.js";
import { renderMandatoryBlock } from "../src/mandatory-rules.js";
import { run as runSetup, setupProject } from "../hosts/pi/project-setup.js";

const ROOT = realpathSync(resolve(import.meta.dirname, ".."));
const SETUP_CLI = join(ROOT, "hosts/pi/project-setup.js");
const HOST_CHECK_CLI = join(ROOT, "src/host-check-cli.js");
const ROLES_CLI = join(ROOT, "src/roles-cli.js");
const POSIX_FAKE_PI_SKIP = process.platform === "win32"
  ? "该组使用可执行 shebang 假 pi；Windows 由 --skip-models 路径覆盖文件合并契约"
  : false;

function temporaryDirectory(t, prefix = "pm-pi-setup-acceptance-") {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function parseLine(text) {
  const lines = text.trim().split(/\r?\n/u);
  assert.equal(lines.length, 1, text);
  return JSON.parse(lines[0]);
}

function setupCli(args, options = {}) {
  return spawnSync(process.execPath, [SETUP_CLI, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 45_000,
    env: options.env ?? process.env,
    windowsHide: true,
  });
}

function hostCheck(project) {
  const result = spawnSync(
    process.execPath,
    [HOST_CHECK_CLI, "check", "--project", project, "--host", "pi"],
    { cwd: ROOT, encoding: "utf8", timeout: 20_000, windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return parseLine(result.stdout);
}

function statusMap(payload) {
  return Object.fromEntries(payload.items.map(({ id, status }) => [id, status]));
}

function snapshot(path) {
  if (!existsSync(path)) return null;
  const details = lstatSync(path);
  if (details.isSymbolicLink()) {
    return { type: "link", mode: details.mode, mtimeMs: details.mtimeMs, size: details.size };
  }
  if (details.isFile()) {
    return {
      type: "file",
      mode: details.mode,
      mtimeMs: details.mtimeMs,
      bytes: readFileSync(path).toString("base64"),
    };
  }
  return {
    type: "directory",
    mode: details.mode,
    mtimeMs: details.mtimeMs,
    entries: Object.fromEntries(
      readdirSync(path).sort().map((name) => [name, snapshot(join(path, name))]),
    ),
  };
}

function fakePi(t, models, { marker = null } = {}) {
  const directory = temporaryDirectory(t, "pm-pi-setup-fake-");
  const command = join(directory, "fake-pi");
  const source = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const models = ${JSON.stringify(models)};
const marker = ${JSON.stringify(marker)};
if (marker) appendFileSync(marker, JSON.stringify({ argv: process.argv.slice(2) }) + "\\n");
let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  pending += chunk;
  const newline = pending.indexOf("\\n");
  if (newline < 0) return;
  const request = JSON.parse(pending.slice(0, newline));
  process.stdout.write(JSON.stringify({
    id: request.id,
    type: "response",
    command: "get_available_models",
    success: true,
    data: { models },
  }) + "\\n");
});
`;
  writeFileSync(command, source, { mode: 0o755 });
  chmodSync(command, 0o755);
  return command;
}

function assertCliError(result, code) {
  assert.equal(result.status, 1, result.stdout || result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseLine(result.stderr);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.deepEqual(Object.keys(payload.error), ["code", "message"]);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  assert.ok(payload.error.message.length > 0);
  return payload;
}

function assertNoManagedFiles(project) {
  assert.equal(existsSync(join(project, "AGENTS.md")), false);
  assert.equal(existsSync(join(project, ".pi")), false);
}

function model(provider, id, contextWindow) {
  return { provider, id, contextWindow };
}

test("bootstrap 公共导出、内容、M25 与 LF/CRLF 检查状态符合契约", () => {
  assert.equal(BOOTSTRAP_VERSION, 1);
  assert.equal(BOOTSTRAP_BEGIN, "<!-- pm-skill:bootstrap v1 begin -->");
  assert.equal(BOOTSTRAP_END, "<!-- pm-skill:bootstrap v1 end -->");
  assert.equal(typeof renderBootstrapBlock, "function");
  assert.equal(typeof inspectBootstrapBlock, "function");

  const block = renderBootstrapBlock();
  for (const required of [
    "pm-skill`技能",
    "pm-skill` MCP",
    "/pm-checkpoint",
    "/pm-restore",
    "70%",
    "5次上限",
  ]) assert.ok(block.includes(required), required);
  assert.doesNotMatch(block, /(?:^|[\s("'`])\/(?:home|Users|opt|var|tmp)\//mu);
  assert.doesNotMatch(block, /[A-Za-z]:[\\/]/u);
  for (const line of block.split("\n")) {
    assert.ok(Array.from(line).length <= 120, line);
    if (line.startsWith("|")) {
      for (const cell of line.split("|").slice(1, -1)) {
        assert.ok(Array.from(cell.trim()).length <= 120, cell);
      }
    }
  }

  assert.deepEqual(inspectBootstrapBlock("ordinary text"), { status: "missing" });
  assert.equal(inspectBootstrapBlock(block).status, "current");
  assert.equal(inspectBootstrapBlock(block.replace("70%", "60%")).status, "stale");
  assert.equal(inspectBootstrapBlock(block.replaceAll("\n", "\r\n")).status, "stale");
  for (const conflict of [
    `${block}${block}`,
    `${BOOTSTRAP_BEGIN}\n`,
    `${BOOTSTRAP_END}\n`,
    `${BOOTSTRAP_END}\n${BOOTSTRAP_BEGIN}\n`,
    `${BOOTSTRAP_BEGIN}\n${BOOTSTRAP_BEGIN}\n${BOOTSTRAP_END}\n`,
  ]) assert.equal(inspectBootstrapBlock(conflict).status, "conflict");
});

test("project-setup 模块导出 run/setupProject，帮助为单行 JSON", async () => {
  assert.equal(typeof runSetup, "function");
  assert.equal(typeof setupProject, "function");
  const moduleHelp = await runSetup(["--help"]);
  assert.match(moduleHelp.usage, /project-setup\.js/u);

  const help = setupCli(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stderr, "");
  const payload = parseLine(help.stdout);
  assert.equal(payload.usage, moduleHelp.usage);
  assert.deepEqual(Object.keys(payload.options), [
    "syntax",
    "project",
    "write",
    "pi",
    "model",
    "skip-models",
  ]);
});

test("CLI 拒绝缺项、未知项、重复项、混用、位置参数、不存在目录与空 pi", (t) => {
  const project = temporaryDirectory(t);
  const cases = [
    [],
    ["--project"],
    ["--unknown"],
    ["position"],
    ["--project", project, "position"],
    ["--project", project, "--project", project],
    ["--project", project, "--write", "--write"],
    ["--project", project, "--skip-models", "--skip-models"],
    ["--project", project, "--pi", "pi", "--pi", "pi"],
    ["--project", project, "--model", "a/b", "--model", "a/b"],
    ["--project", project, "--skip-models", "--model", "a/b"],
    ["--project", join(project, "missing"), "--skip-models"],
    ["--project", project, "--pi", "", "--skip-models"],
  ];
  for (const args of cases) assertCliError(setupCli(args), "INVALID_ARGUMENT");
});

test("CLI 拒绝符号链接项目目录", { skip: SYMLINK_SKIP }, (t) => {
  const root = temporaryDirectory(t);
  const project = join(root, "project");
  const linked = join(root, "linked");
  mkdirSync(project);
  symlinkSync(project, linked, "dir");
  assertCliError(setupCli(["--project", linked, "--skip-models"]), "UNSAFE_PATH");
});

test("默认预览查询模型但不创建或修改目标项目的任何字节、mtime 或目录", { skip: POSIX_FAKE_PI_SKIP }, (t) => {
  const project = temporaryDirectory(t);
  const marker = join(temporaryDirectory(t, "pm-pi-setup-marker-"), "calls.jsonl");
  writeFileSync(join(project, "ordinary.txt"), "preserve me\n");
  mkdirSync(join(project, "nested"));
  writeFileSync(join(project, "nested/value.bin"), Buffer.from([0, 1, 2, 255]));
  const before = snapshot(project);
  const pi = fakePi(t, [model("openai", "preview", 1000)], { marker });

  const result = setupCli(["--project", project, "--pi", pi]);
  assert.equal(result.status, 0, result.stderr);
  const payload = parseLine(result.stdout);
  assert.equal(payload.write, false);
  assert.equal(payload.written, false);
  assert.equal(payload.models.status, "queried");
  assert.deepEqual(snapshot(project), before);
  assert.equal(existsSync(join(project, ".pi")), false);
  assert.equal(existsSync(join(project, "AGENTS.md")), false);
  assert.equal(readFileSync(marker, "utf8").trim().split("\n").length, 1);
});

test("--write 合并三文件、修正旧版倒序区块、保留用户配置并完全幂等", { skip: POSIX_FAKE_PI_SKIP }, async (t) => {
  const project = temporaryDirectory(t);
  const stale = renderBootstrapBlock().replace("70%", "65%");
  writeFileSync(
    join(project, "AGENTS.md"),
    `# 用户规则\n\n保留这段。\n\n${renderMandatoryBlock()}\n${stale}`,
  );
  mkdirSync(join(project, ".pi"));
  const skillAlias = join(ROOT, "src", "..", "SKILL.md");
  const extensionAlias = join(ROOT, "hosts", "pi", "..", "pi", "compaction-guard.js");
  const pmpExtension = realpathSync(join(ROOT, "hosts/pi/pmp-extension.js"));
  writeJson(join(project, ".pi/settings.json"), {
    theme: "dark",
    skills: ["keep-skill", skillAlias],
    extensions: ["keep-extension", extensionAlias],
    compaction: {
      keepRecentTokens: 12_345,
      custom: true,
      modelOverrides: {
        "openai/model": { keep: true, reserveTokens: 9 },
        "other/model": { reserveTokens: 88, custom: "preserve" },
      },
    },
  });
  writeJson(join(project, ".pi/mcp.json"), {
    custom: { preserved: true },
    mcpServers: { other: { command: "other", args: ["x"] } },
  });
  const pi = fakePi(t, [model("openai", "model", 1000), model("new", "model", 2000)]);

  const beforePreview = snapshot(project);
  const preview = await setupProject({ project, pi, write: false });
  assert.equal(preview.written, false);
  assert.deepEqual(preview.files.piSettings.content.extensions, [
    "keep-extension",
    realpathSync(join(ROOT, "hosts/pi/compaction-guard.js")),
    pmpExtension,
  ]);
  assert.deepEqual(snapshot(project), beforePreview);

  const first = await setupProject({ project, pi, write: true });
  assert.equal(first.written, true);
  assert.deepEqual(first.commands, ["/pm-restore", "/pm-checkpoint", "/pmp"]);
  assert.ok(first.notices.some((notice) => notice.includes(".pi/")));
  assert.ok(first.notices.some((notice) => notice.includes("信任")));
  assert.ok(first.notices.some((notice) => notice.includes("/reload")));

  const agents = readFileSync(join(project, "AGENTS.md"), "utf8");
  assert.ok(agents.includes("# 用户规则"));
  assert.ok(agents.includes("保留这段。"));
  assert.equal(inspectBootstrapBlock(agents).status, "current");
  assert.ok(agents.indexOf(BOOTSTRAP_BEGIN) < agents.indexOf("pm-skill:mandatory v1 begin"));
  assert.equal(agents.split(BOOTSTRAP_BEGIN).length - 1, 1);

  const settingsPath = join(project, ".pi/settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.equal(settings.theme, "dark");
  assert.deepEqual(settings.skills, ["keep-skill", realpathSync(join(ROOT, "SKILL.md"))]);
  assert.deepEqual(settings.extensions, [
    "keep-extension",
    realpathSync(join(ROOT, "hosts/pi/compaction-guard.js")),
    pmpExtension,
  ]);
  assert.equal(settings.compaction.enabled, true);
  assert.equal(settings.compaction.keepRecentTokens, 12_345);
  assert.equal(settings.compaction.custom, true);
  assert.deepEqual(settings.compaction.modelOverrides["openai/model"], {
    keep: true,
    reserveTokens: 301,
  });
  assert.deepEqual(settings.compaction.modelOverrides["new/model"], { reserveTokens: 601 });
  assert.deepEqual(settings.compaction.modelOverrides["other/model"], {
    reserveTokens: 88,
    custom: "preserve",
  });

  const mcpPath = join(project, ".pi/mcp.json");
  const mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
  assert.equal(mcp.$schema, "https://pi.dev/schemas/mcp.schema.json");
  assert.deepEqual(mcp.custom, { preserved: true });
  assert.deepEqual(mcp.mcpServers.other, { command: "other", args: ["x"] });
  assert.equal(existsSync(mcp.mcpServers["pm-skill"].command), true);
  assert.equal(mcp.mcpServers["pm-skill"].command, realpathSync(process.execPath));
  assert.deepEqual(mcp.mcpServers["pm-skill"].args, [realpathSync(join(ROOT, "src/mcp-server.js"))]);

  const afterFirst = snapshot(project);
  const second = await setupProject({ project, pi, write: true });
  assert.equal(second.written, false);
  assert.equal(second.files.agentsMd.written, false);
  assert.equal(second.files.piSettings.written, false);
  assert.equal(second.files.piMcp.written, false);
  assert.deepEqual(snapshot(project), afterFirst);
});

test("全新 --skip-models 安全写入且不调用 pi、不伪造 modelOverrides", async (t) => {
  const project = temporaryDirectory(t);
  const unavailable = join(project, "must-not-run-pi");
  const payload = await setupProject({ project, pi: unavailable, skipModels: true, write: true });
  assert.equal(payload.models.status, "skipped");
  assert.equal(payload.written, true);
  assert.equal(inspectBootstrapBlock(readFileSync(join(project, "AGENTS.md"))).status, "current");

  const settings = JSON.parse(readFileSync(join(project, ".pi/settings.json"), "utf8"));
  assert.equal(settings.compaction.enabled, true);
  assert.equal(Object.hasOwn(settings.compaction, "modelOverrides"), false);
  assert.ok(settings.skills.includes(realpathSync(join(ROOT, "SKILL.md"))));
  assert.ok(settings.extensions.includes(realpathSync(join(ROOT, "hosts/pi/compaction-guard.js"))));
  assert.ok(settings.extensions.includes(realpathSync(join(ROOT, "hosts/pi/pmp-extension.js"))));
  assert.equal(typeof JSON.parse(readFileSync(join(project, ".pi/mcp.json"), "utf8"))
    .mcpServers["pm-skill"], "object");
  assertPosixMode(statSync(join(project, ".pi")).mode, 0o700);
  assertPosixMode(statSync(join(project, ".pi/settings.json")).mode, 0o600);
  assertPosixMode(statSync(join(project, ".pi/mcp.json")).mode, 0o600);
});

test("--skip-models 保留已有 modelOverrides 和其它字段", async (t) => {
  const project = temporaryDirectory(t);
  writeJson(join(project, ".pi/settings.json"), {
    untouched: true,
    compaction: {
      enabled: false,
      keepRecentTokens: 777,
      modelOverrides: { "keep/model": { reserveTokens: 42, other: true } },
    },
  });
  await setupProject({ project, pi: join(project, "must-not-run"), skipModels: true, write: true });
  const settings = JSON.parse(readFileSync(join(project, ".pi/settings.json"), "utf8"));
  assert.equal(settings.untouched, true);
  assert.equal(settings.compaction.enabled, true);
  assert.equal(settings.compaction.keepRecentTokens, 777);
  assert.deepEqual(settings.compaction.modelOverrides, {
    "keep/model": { reserveTokens: 42, other: true },
  });
});

test("pi 不可用与未知模型在任何写入前失败", { skip: POSIX_FAKE_PI_SKIP }, async (t) => {
  const unavailableProject = temporaryDirectory(t);
  writeFileSync(join(unavailableProject, "sentinel"), "unchanged");
  const unavailableBefore = snapshot(unavailableProject);
  await assert.rejects(
    setupProject({ project: unavailableProject, pi: join(unavailableProject, "missing-pi"), write: true }),
    (error) => error?.code === "PI_UNAVAILABLE",
  );
  assert.deepEqual(snapshot(unavailableProject), unavailableBefore);

  const unknownProject = temporaryDirectory(t);
  writeFileSync(join(unknownProject, "sentinel"), "unchanged");
  const unknownBefore = snapshot(unknownProject);
  const pi = fakePi(t, [model("known", "model", 1000)]);
  await assert.rejects(
    setupProject({ project: unknownProject, pi, models: ["missing/model"], write: true }),
    (error) => error?.code === "MODEL_NOT_FOUND",
  );
  assert.deepEqual(snapshot(unknownProject), unknownBefore);
});

test("AGENTS 冲突、非法 settings/mcp 在全量前置校验中零部分写入", async (t) => {
  const cases = [
    {
      name: "bootstrap marker conflict",
      prepare(project) { writeFileSync(join(project, "AGENTS.md"), `${BOOTSTRAP_BEGIN}\n`); },
      code: "CONFLICT",
    },
    {
      name: "settings malformed JSON",
      prepare(project) { mkdirSync(join(project, ".pi")); writeFileSync(join(project, ".pi/settings.json"), "{"); },
      code: "INVALID_SETTINGS",
    },
    {
      name: "settings invalid field",
      prepare(project) { writeJson(join(project, ".pi/settings.json"), { skills: "bad" }); },
      code: "INVALID_SETTINGS",
    },
    {
      name: "mcp malformed JSON",
      prepare(project) { mkdirSync(join(project, ".pi")); writeFileSync(join(project, ".pi/mcp.json"), "["); },
      code: "INVALID_SETTINGS",
    },
    {
      name: "mcp invalid field",
      prepare(project) { writeJson(join(project, ".pi/mcp.json"), { mcpServers: [] }); },
      code: "INVALID_SETTINGS",
    },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async (subtest) => {
      const project = temporaryDirectory(subtest);
      entry.prepare(project);
      const before = snapshot(project);
      await assert.rejects(
        setupProject({ project, skipModels: true, write: true }),
        (error) => error?.code === entry.code,
      );
      assert.deepEqual(snapshot(project), before);
    });
  }
});

test("符号链接 .pi/AGENTS/settings/mcp 均 UNSAFE_PATH 且不修改项目或引用目标", { skip: SYMLINK_SKIP }, async (t) => {
  const kinds = ["pi", "agents", "settings", "mcp"];
  for (const kind of kinds) {
    await t.test(kind, async (subtest) => {
      const root = temporaryDirectory(subtest);
      const project = join(root, "project");
      const outside = join(root, "outside");
      mkdirSync(project);
      mkdirSync(outside);
      const referent = join(outside, "referent");
      writeFileSync(referent, "outside sentinel");
      if (kind === "pi") {
        const outsidePi = join(outside, "pi-dir");
        mkdirSync(outsidePi);
        writeFileSync(join(outsidePi, "sentinel"), "outside sentinel");
        symlinkSync(outsidePi, join(project, ".pi"), "dir");
      } else if (kind === "agents") {
        symlinkSync(referent, join(project, "AGENTS.md"), "file");
      } else {
        mkdirSync(join(project, ".pi"));
        symlinkSync(referent, join(project, `.pi/${kind}.json`), "file");
      }
      const projectBefore = snapshot(project);
      const outsideBefore = snapshot(outside);
      await assert.rejects(
        setupProject({ project, skipModels: true, write: true }),
        (error) => error?.code === "UNSAFE_PATH",
      );
      assert.deepEqual(snapshot(project), projectBefore);
      assert.deepEqual(snapshot(outside), outsideBefore);
    });
  }
});

test("host-check CLI 在接入前后、关闭 compaction 与 skip-models 时给出规定状态", { skip: POSIX_FAKE_PI_SKIP }, async (t) => {
  const project = temporaryDirectory(t);
  assert.deepEqual(statusMap(hostCheck(project)), {
    extension: "missing",
    trigger70: "missing",
    mcp: "missing",
    bootstrap: "missing",
  });

  const pi = fakePi(t, [model("openai", "model", 1000), model("other", "model", 2000)]);
  const setup = setupCli(["--project", project, "--pi", pi, "--write"]);
  assert.equal(setup.status, 0, setup.stderr);
  const after = hostCheck(project);
  assert.deepEqual(statusMap(after), {
    extension: "ok",
    trigger70: "unknown",
    mcp: "ok",
    bootstrap: "ok",
  });
  assert.match(after.items.find(({ id }) => id === "trigger70").detail, /configures 2 model/u);

  const settingsPath = join(project, ".pi/settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  settings.compaction.enabled = false;
  writeJson(settingsPath, settings);
  assert.equal(statusMap(hostCheck(project)).trigger70, "different");

  const skippedProject = temporaryDirectory(t);
  const skipped = setupCli(["--project", skippedProject, "--skip-models", "--write"]);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.deepEqual(statusMap(hostCheck(skippedProject)), {
    extension: "ok",
    trigger70: "missing",
    mcp: "ok",
    bootstrap: "ok",
  });
});

test("host.pi-setup 能力已注册为 user consent 的 file effect", () => {
  const result = spawnSync(process.execPath, [ROLES_CLI, "cap", "--id", "host.pi-setup"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const capability = parseLine(result.stdout);
  assert.equal(capability.id, "host.pi-setup");
  assert.equal(capability.consent, "user");
  assert.equal(capability.effect, "file");
  assert.match(capability.run, /hosts[\\/]pi[\\/]project-setup\.js/u);
});
