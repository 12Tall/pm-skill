import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { isDirectExecution, run } from "../src/error-pattern-cli.js";
import { ProjectStore } from "../src/project-store.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "src", "error-pattern-cli.js");

function fixture(t) {
  const project = mkdtempSync(join(tmpdir(), "pm-error-pattern-cli-"));
  t.after(() => rmSync(project, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(project, {
    name: "错误模式 CLI 测试",
    objective: "验证 T-142",
  });
  const store = new ProjectStore(project);
  try {
    store.apply({
      expectedRevision: store.info().revision,
      actor: "error-pattern-cli-test",
      reason: "准备约束来源与节点",
      changes: [
        {
          op: "input.add",
          id: "U-CLI-SOURCE",
          kind: "user",
          text: "将反复错误升级为约束",
          source: "T-142 测试",
        },
        {
          op: "node.add",
          id: "T-CLI-NODE",
          title: "修复路径处理",
          description: "消除平台专属路径",
          acceptance: "可移植性测试通过",
        },
      ],
    });
  } finally {
    store.close();
  }
  return project;
}

function invokeCli(cli, args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
}

function invoke(args) {
  return invokeCli(CLI, args);
}

function success(args) {
  const result = invoke(args);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.doesNotThrow(() => JSON.parse(result.stdout), result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function failure(args) {
  const result = invoke(args);
  assert.equal(result.signal, null);
  assert.notEqual(result.status, 0, result.stdout);
  assert.equal(result.stdout, "");
  assert.doesNotThrow(() => JSON.parse(result.stderr), result.stderr);
  return { result, payload: JSON.parse(result.stderr) };
}

test("错误模式 CLI 完成记录、过滤、约束提议与关联查询", async (t) => {
  const project = fixture(t);

  assert.equal(isDirectExecution(), false);
  assert.match((await run(["--help"])).usage, /error-pattern-cli\.js/u);
  assert.match(success(["--help"]).usage, /error-pattern-cli\.js/u);

  const first = success([
    "record",
    "--project", project,
    "--category", "test_ci_failure",
    "--signature", "Windows Path Failure",
    "--id", "ERR-CLI",
    "--occurred-at", "2026-01-01T00:00:00Z",
    "--link", "ci:RUN-1",
  ]);
  assert.equal(first.id, "ERR-CLI");
  assert.equal(first.count, 1);
  assert.equal(first.recurring, false);
  assert.equal(Object.hasOwn(first, "suggestion"), false);
  assert.deepEqual(first.links, [{ kind: "ci", targetId: "RUN-1" }]);

  const second = success([
    "record",
    "--project", project,
    "--category", "test_ci_failure",
    "--signature", "windows path failure",
    "--prevention", "统一使用 path.join",
    "--occurred-at", "2026-01-02T00:00:00Z",
    "--link", "review:REV-2",
  ]);
  assert.equal(second.id, "ERR-CLI");
  assert.equal(second.count, 2);
  assert.equal(second.recurring, true);
  assert.equal(second.suggestion, "propose-constraint");

  const listed = success([
    "list",
    "--project", project,
    "--category", "test_ci_failure",
    "--recurring", "true",
  ]);
  assert.deepEqual(listed.map(({ id }) => id), ["ERR-CLI"]);

  const proposed = success([
    "propose-constraint",
    "--project", project,
    "--id", "ERR-CLI",
    "--rule", "路径必须由平台无关 API 生成",
    "--scope", "文件路径处理",
    "--forbidden", "禁止拼接平台专属分隔符",
    "--verification", "运行可移植性测试",
    "--source-input", "U-CLI-SOURCE",
    "--title", "防范路径错误",
    "--constraint-id", "C-CLI-PATH",
    "--node", "T-CLI-NODE",
  ]);
  assert.equal(proposed.status, "proposed");
  assert.equal(proposed.constraintId, "C-CLI-PATH");
  assert.equal(proposed.pattern.constraintId, "C-CLI-PATH");

  const afterProposal = success([
    "record",
    "--project", project,
    "--category", "test_ci_failure",
    "--signature", "WINDOWS PATH FAILURE",
    "--occurred-at", "2026-01-03T00:00:00Z",
  ]);
  assert.equal(afterProposal.count, 3);
  assert.equal(Object.hasOwn(afterProposal, "suggestion"), false);

  const shown = success(["show", "--project", project, "--id", "ERR-CLI"]);
  assert.equal(shown.recurring, true);
  assert.equal(shown.constraintId, "C-CLI-PATH");
  assert.deepEqual(shown.links, [
    { kind: "ci", targetId: "RUN-1" },
    { kind: "review", targetId: "REV-2" },
  ]);
});

test("通过符号链接目录启动 CLI 时 --help 仍输出 JSON", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pm-error-pattern-cli-link-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const linkedRoot = join(root, "linked-root");
  symlinkSync(ROOT, linkedRoot, process.platform === "win32" ? "junction" : "dir");

  const result = invokeCli(join(linkedRoot, "src", "error-pattern-cli.js"), ["--help"]);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  assert.match(JSON.parse(result.stdout).usage, /error-pattern-cli\.js/u);
});

test("错误模式 CLI 对非法参数和不存在记录返回 JSON 错误与非零退出码", (t) => {
  const project = fixture(t);

  const invalidBoolean = failure([
    "list", "--project", project, "--recurring", "yes",
  ]);
  assert.equal(invalidBoolean.payload.error.code, "INVALID_ARGUMENT");
  assert.match(invalidBoolean.payload.error.message, /true or false/u);

  const unknownOption = failure([
    "list", "--project", project, "--unknown", "value",
  ]);
  assert.equal(unknownOption.payload.error.code, "INVALID_ARGUMENT");
  assert.match(unknownOption.payload.error.message, /unknown option/u);

  const missing = failure(["show", "--project", project]);
  assert.equal(missing.payload.error.code, "INVALID_ARGUMENT");

  const notFound = failure([
    "show", "--project", project, "--id", "ERR-MISSING",
  ]);
  assert.equal(notFound.payload.error.code, "NOT_FOUND");
});
