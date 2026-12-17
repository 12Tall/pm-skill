import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { run as runProjectCli } from "../src/project-cli.js";
import { ProjectStore } from "../src/project-store.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROJECT_CLI = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));
const MCP_SERVER = fileURLToPath(new URL("../src/mcp-server.js", import.meta.url));

function temporaryProject(t) {
  const project = mkdtempSync(join(tmpdir(), "pm-input-capture-"));
  t.after(() => rmSync(project, { recursive: true, force: true, maxRetries: 5 }));
  return project;
}

async function initializedProject(t) {
  const project = temporaryProject(t);
  await runProjectCli([
    "init", "--project", project, "--name", "原话录入", "--objective", "验证轻量录入",
  ]);
  return project;
}

function cli(args, input = undefined) {
  return spawnSync(process.execPath, [PROJECT_CLI, ...args], {
    cwd: ROOT,
    input,
    encoding: "utf8",
    windowsHide: true,
  });
}

function cliJson(args, input = undefined) {
  const result = cli(args, input);
  const text = (result.stdout || result.stderr).trim();
  assert.notEqual(text, "", result.stderr);
  return { ...result, value: JSON.parse(text) };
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

function successfulMcp(response) {
  assert.equal(response.error, undefined);
  assert.equal(response.result.isError, false);
  return response.result.structuredContent;
}

test("capture CLI用--text与--stdin原样保存，并支持自动与指定ID", async (t) => {
  const project = await initializedProject(t);
  const quoted = "用户说：\"不要改写\"";
  const first = cliJson([
    "capture", "--project", project, "--label", "feature", "--text", quoted,
  ]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.value.id, /^U-CAP-2-[0-9A-F]{8}$/u);
  assert.deepEqual(first.value, {
    id: first.value.id,
    revision: 2,
    label: "feature",
  });

  const multiline = "第一行\n第二行含'单引号'与\"双引号\"\n";
  const second = cliJson([
    "capture", "--project", project, "--label", "question", "--stdin", "--id", "U-STDIN",
  ], multiline);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(second.value, {
    id: "U-STDIN",
    revision: 3,
    label: "question",
  });

  const store = new ProjectStore(project);
  try {
    assert.equal(store.input(first.value.id).text, quoted);
    assert.equal(store.input("U-STDIN").text, multiline);
    assert.deepEqual(store.labels().items.map(({ inputId, label }) => ({ inputId, label })), [
      { inputId: first.value.id, label: "feature" },
      { inputId: "U-STDIN", label: "question" },
    ].sort((left, right) => left.inputId.localeCompare(right.inputId)));
  } finally {
    store.close();
  }
});

test("capture重复ID整笔回滚，非法标签给出allowed，text与stdin严格二选一", async (t) => {
  const project = await initializedProject(t);
  await runProjectCli([
    "capture", "--project", project, "--label", "bug", "--text", "第一次", "--id", "U-DUP",
  ]);
  const before = await runProjectCli(["info", "--project", project]);

  const duplicate = cliJson([
    "capture", "--project", project, "--label", "docs", "--text", "第二次", "--id", "U-DUP",
  ]);
  assert.equal(duplicate.status, 1);
  assert.equal(duplicate.value.error.code, "CONFLICT");
  assert.equal((await runProjectCli(["info", "--project", project])).revision, before.revision);

  const invalidLabel = cliJson([
    "capture", "--project", project, "--label", "secret", "--text", "正文",
  ]);
  assert.equal(invalidLabel.status, 1);
  assert.match(invalidLabel.value.error.message, /allowed: feature, bug, docs, question, other/u);

  for (const args of [
    ["capture", "--project", project, "--label", "bug"],
    ["capture", "--project", project, "--label", "bug", "--text", "正文", "--stdin"],
  ]) {
    const failed = cliJson(args, "标准输入");
    assert.equal(failed.status, 1);
    assert.equal(failed.value.error.code, "INVALID_ARGUMENT");
  }

  const store = new ProjectStore(project);
  try {
    assert.equal(store.input("U-DUP").text, "第一次");
    assert.equal(store.labels().items.find(({ inputId }) => inputId === "U-DUP").label, "bug");
  } finally {
    store.close();
  }
});

test("capture审计历史与标签回读一致，by=user使用本条原话作为标签来源", async (t) => {
  const project = await initializedProject(t);
  const result = await runProjectCli([
    "capture", "--project", project, "--label", "other", "--text", "用户自行归类",
    "--id", "U-USER-LABEL", "--source", "direct:user", "--by", "user",
    "--actor", "host", "--reason", "M7 test",
  ]);
  assert.equal(result.revision, 2);
  assert.deepEqual(result, { id: "U-USER-LABEL", label: "other", revision: 2 });

  const store = new ProjectStore(project);
  try {
    const history = store.history({ after: 1, limit: 10 });
    assert.equal(history.length, 1);
    assert.equal(history[0].actor, "host");
    assert.equal(history[0].reason, "M7 test");
    assert.deepEqual(history[0].changes, [
      {
        op: "input.add",
        id: "U-USER-LABEL",
        kind: "user",
        text: "用户自行归类",
        source: "direct:user",
      },
      {
        op: "label.set",
        inputId: "U-USER-LABEL",
        label: "other",
        by: "user",
        sourceInputId: "U-USER-LABEL",
      },
    ]);
    assert.deepEqual(store.labels().items, [{
      inputId: "U-USER-LABEL",
      label: "other",
      by: "user",
      sourceInputId: "U-USER-LABEL",
      revision: 2,
    }]);
  } finally {
    store.close();
  }
});

test("pm_call可调用input.capture且仍无需expectedRevision", async (t) => {
  const project = await initializedProject(t);
  const response = mcpCall("input.capture", {
    project,
    label: "docs",
    text: "MCP原话\n保持换行",
    id: "U-MCP-CAPTURE",
  });
  assert.deepEqual(successfulMcp(response), {
    id: "U-MCP-CAPTURE",
    revision: 2,
    label: "docs",
  });
  assert.equal((await runProjectCli([
    "input", "--project", project, "--id", "U-MCP-CAPTURE",
  ])).text, "MCP原话\n保持换行");
});

test("R1c MCP与CLI校验报错均列出allowed允许值", async (t) => {
  const project = await initializedProject(t);

  const badBy = cliJson([
    "capture", "--project", project, "--label", "bug", "--text", "正文", "--by", "invalid",
  ]);
  assert.equal(badBy.status, 1);
  assert.equal(badBy.value.error.code, "INVALID_ARGUMENT");
  assert.match(badBy.value.error.message, /allowed: agent, user/u);

  const badLabel = mcpCall("input.capture", {
    project,
    label: "invalid",
    text: "正文",
  });
  assert.equal(badLabel.result.isError, true);
  assert.equal(badLabel.result.structuredContent.error.code, "INVALID_ARGUMENT");
  assert.match(
    badLabel.result.structuredContent.error.message,
    /allowed: feature, bug, docs, question, other/u,
  );

  const extraArg = mcpCall("input.capture", {
    project,
    label: "bug",
    text: "正文",
    unknownKey: "x",
  });
  assert.equal(extraArg.result.isError, true);
  assert.equal(extraArg.result.structuredContent.error.code, "INVALID_ARGUMENT");
  assert.match(extraArg.result.structuredContent.error.message, /allowed:/u);
});
