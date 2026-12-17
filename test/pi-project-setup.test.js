import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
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
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";

import { assertPosixMode, SYMLINK_SKIP } from "./fs-capabilities.js";
import {
  BOOTSTRAP_BEGIN,
  BOOTSTRAP_END,
  inspectBootstrapBlock,
  renderBootstrapBlock,
} from "../src/bootstrap-block.js";
import {
  MANDATORY_BEGIN,
  MANDATORY_END,
  renderMandatoryBlock,
} from "../src/mandatory-rules.js";
import { setupProject } from "../hosts/pi/project-setup.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "hosts/pi/project-setup.js");
const POSIX_FAKE_PI_SKIP = process.platform === "win32"
  ? "shebang 假 pi 仅在 POSIX 直接可执行；Windows 由 --skip-models 覆盖合并路径"
  : false;

function fixture(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "pm-pi-setup-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function fakePi(t, models) {
  const directory = fixture(t);
  const path = join(directory, "fake-pi");
  writeFileSync(path, `#!/usr/bin/env node
const models = ${JSON.stringify(models)};
let input = "";
let answered = false;
process.stdin.on("data", (chunk) => {
  input += chunk;
  if (answered || !input.includes("\\n")) return;
  answered = true;
  const request = JSON.parse(input.slice(0, input.indexOf("\\n")));
  process.stdout.write(JSON.stringify({
    id: request.id,
    type: "response",
    command: "get_available_models",
    success: true,
    data: { models },
  }) + "\\n");
});
process.stdin.on("end", () => process.exit(0));
`);
  chmodSync(path, 0o755);
  return path;
}

function run(args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 40_000,
  });
}

test("bootstrap block 可渲染并区分 missing、current、stale、conflict 与 CRLF", () => {
  const block = renderBootstrapBlock();
  assert.ok(block.startsWith(BOOTSTRAP_BEGIN));
  assert.ok(block.endsWith(`${BOOTSTRAP_END}\n`));
  assert.equal(inspectBootstrapBlock("").status, "missing");
  assert.equal(inspectBootstrapBlock(block).status, "current");
  assert.equal(inspectBootstrapBlock(block.replace("70%", "60%")).status, "stale");
  assert.equal(inspectBootstrapBlock(`${block}${block}`).status, "conflict");
  assert.equal(inspectBootstrapBlock(block.replaceAll("\n", "\r\n")).status, "stale");
  for (const line of block.split("\n")) assert.ok(Array.from(line).length <= 120, line);
  assert.doesNotMatch(block, /\/(?:home|Users|opt)\//u);
});

test("预览不写盘，写入合并三文件并保持幂等", { skip: POSIX_FAKE_PI_SKIP }, async (t) => {
  const project = fixture(t);
  const pi = fakePi(t, [{ provider: "openai", id: "model", contextWindow: 1000 }]);
  writeFileSync(join(project, "AGENTS.md"), `# 用户说明\n\n${renderMandatoryBlock()}`);
  mkdirSync(join(project, ".pi"));
  writeFileSync(join(project, ".pi/settings.json"), JSON.stringify({
    theme: "dark",
    skills: ["keep-skill"],
    extensions: ["keep-extension"],
    compaction: {
      keepRecentTokens: 123,
      modelOverrides: { "openai/model": { other: true }, "keep/model": { reserveTokens: 8 } },
    },
  }));
  writeFileSync(join(project, ".pi/mcp.json"), JSON.stringify({
    other: true,
    mcpServers: { keep: { command: "keep" } },
  }));
  const originalSettingsMode = lstatSync(join(project, ".pi/settings.json")).mode & 0o777;

  const preview = await setupProject({ project, pi, models: [], write: false });
  assert.equal(preview.write, false);
  assert.equal(preview.written, false);
  assert.equal(existsSync(join(project, ".pi/mcp.json")), true);
  assert.equal(preview.files.piSettings.content.theme, "dark");
  assert.equal(preview.files.piSettings.content.compaction.enabled, true);
  assert.equal(preview.files.piSettings.content.compaction.keepRecentTokens, 123);
  assert.deepEqual(preview.files.piSettings.content.compaction.modelOverrides["openai/model"], {
    other: true,
    reserveTokens: 301,
  });

  const written = await setupProject({ project, pi, models: [], write: true });
  assert.equal(written.written, true);
  assert.equal(inspectBootstrapBlock(readFileSync(join(project, "AGENTS.md"))).status, "current");
  const agents = readFileSync(join(project, "AGENTS.md"), "utf8");
  assert.ok(agents.startsWith("# 用户说明"));
  assert.ok(agents.indexOf(BOOTSTRAP_BEGIN) < agents.indexOf("pm-skill:mandatory"));
  const settings = JSON.parse(readFileSync(join(project, ".pi/settings.json"), "utf8"));
  assert.ok(settings.skills.includes(realpathSync(join(ROOT, "SKILL.md"))));
  assert.ok(settings.extensions.includes(realpathSync(join(ROOT, "hosts/pi/compaction-guard.js"))));
  assert.equal(settings.theme, "dark");
  const mcp = JSON.parse(readFileSync(join(project, ".pi/mcp.json"), "utf8"));
  assert.equal(mcp.other, true);
  assert.deepEqual(mcp.mcpServers.keep, { command: "keep" });
  assert.equal(mcp.mcpServers["pm-skill"].args[0], realpathSync(join(ROOT, "src/mcp-server.js")));
  assertPosixMode(lstatSync(join(project, ".pi/settings.json")).mode, originalSettingsMode);

  const second = await setupProject({ project, pi, models: [], write: true });
  assert.equal(second.written, false);
  assert.equal(second.files.agentsMd.status, "current");
  assert.equal(second.files.piSettings.status, "current");
  assert.equal(second.files.piMcp.status, "current");
});

test("skip-models 新建安全权限并保留缺失的 modelOverrides", async (t) => {
  const project = fixture(t);
  const result = await setupProject({ project, skipModels: true, write: true });
  assert.equal(result.models.status, "skipped");
  assertPosixMode(lstatSync(join(project, ".pi")).mode, 0o700);
  assertPosixMode(lstatSync(join(project, ".pi/settings.json")).mode, 0o600);
  assertPosixMode(lstatSync(join(project, ".pi/mcp.json")).mode, 0o600);
  const settings = JSON.parse(readFileSync(join(project, ".pi/settings.json"), "utf8"));
  assert.equal(settings.compaction.enabled, true);
  assert.equal(Object.hasOwn(settings.compaction, "modelOverrides"), false);
});

test("冲突或非法设置在查询和写盘前失败", async (t) => {
  const project = fixture(t);
  writeFileSync(join(project, "AGENTS.md"), `${BOOTSTRAP_BEGIN}\n`);
  await assert.rejects(
    setupProject({ project, skipModels: true, write: true }),
    (error) => error.code === "CONFLICT",
  );
  assert.equal(existsSync(join(project, ".pi")), false);

  writeFileSync(join(project, "AGENTS.md"), "");
  mkdirSync(join(project, ".pi"));
  writeFileSync(join(project, ".pi/settings.json"), '{"skills":"bad"}');
  await assert.rejects(
    setupProject({ project, skipModels: true, write: true }),
    (error) => error.code === "INVALID_SETTINGS",
  );
  assert.equal(existsSync(join(project, ".pi/mcp.json")), false);
});

test("CLI 校验参数、帮助和符号链接项目", (t) => {
  const project = fixture(t);
  const help = run(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(typeof JSON.parse(help.stdout).usage, "string");
  for (const args of [
    [],
    ["--project", project, "--help"],
    ["--project", project, "--project", project],
    ["--project", project, "--skip-models", "--model", "a/b"],
    ["--project", project, "--unknown"],
    ["position"],
  ]) {
    const result = run(args);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(JSON.parse(result.stderr).error.code, "INVALID_ARGUMENT");
  }
  if (!SYMLINK_SKIP) {
    const link = join(dirname(project), `${basename(project)}-link`);
    symlinkSync(project, link, "dir");
    t.after(() => rmSync(link, { force: true }));
    const unsafe = run(["--project", link, "--skip-models"]);
    assert.equal(unsafe.status, 1);
    assert.equal(JSON.parse(unsafe.stderr).error.code, "UNSAFE_PATH");
  }
});

// —— 第1轮审查证实的缺陷回归测试 ——

test("R1 交叉的 bootstrap 与 mandatory 区块报 CONFLICT 且零写入", async (t) => {
  const project = fixture(t);
  const broken = `${BOOTSTRAP_BEGIN}\n${MANDATORY_BEGIN}\n${BOOTSTRAP_END}\n${MANDATORY_END}\n`;
  writeFileSync(join(project, "AGENTS.md"), broken);
  await assert.rejects(
    setupProject({ project, skipModels: true, write: true }),
    (error) => error.code === "CONFLICT",
  );
  assert.equal(readFileSync(join(project, "AGENTS.md"), "utf8"), broken);
  assert.equal(existsSync(join(project, ".pi")), false);
});

test("R2 合并已有 pm-skill MCP 配置时保留 env/timeout 并重新启用 enabled:false", async (t) => {
  const project = fixture(t);
  mkdirSync(join(project, ".pi"));
  writeFileSync(join(project, ".pi/mcp.json"), JSON.stringify({
    mcpServers: {
      "pm-skill": {
        command: "old-node",
        args: ["old.js"],
        env: { PM_SKILL_USAGE_LOG: "0" },
        timeout: 120,
        enabled: false,
      },
    },
  }));
  await setupProject({ project, skipModels: true, write: true });
  const mcp = JSON.parse(readFileSync(join(project, ".pi/mcp.json"), "utf8"));
  assert.deepEqual(mcp.mcpServers["pm-skill"].env, { PM_SKILL_USAGE_LOG: "0" });
  assert.equal(mcp.mcpServers["pm-skill"].timeout, 120);
  assert.equal(mcp.mcpServers["pm-skill"].enabled, true);
  assert.equal(mcp.mcpServers["pm-skill"].args[0], realpathSync(join(ROOT, "src/mcp-server.js")));
});

test("R5 bootstrap 区块不夸大声明已启用70%自动压缩", () => {
  const block = renderBootstrapBlock();
  assert.equal(block.includes("已启用70%"), false);
  assert.ok(block.includes("host.enforcement-check"));
});
