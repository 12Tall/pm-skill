import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import test from "node:test";

import { readProjectRules } from "../src/project-rules.js";
import { ProjectStore } from "../src/project-store.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "src", "project-rules-cli.js");

function temporaryProject(t, inputs = [{ id: "U-RULE", kind: "user" }]) {
  const project = mkdtempSync(join(tmpdir(), "pm-project-rules-cli-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  ProjectStore.initialize(project, { name: "规则CLI", objective: "验证项目规则" });
  const store = new ProjectStore(project);
  try {
    store.apply({
      expectedRevision: 1,
      actor: "测试",
      reason: "增加输入",
      changes: inputs.map(({ id, kind }) => ({
        op: "input.add",
        id,
        kind,
        text: `${kind} input`,
        source: "test",
      })),
    });
  } finally {
    store.close();
  }
  return project;
}

function cli(args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, PM_SKILL_USAGE_LOG: "0" },
  });
}

function success(args) {
  const result = cli(args);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

function failure(args, code = "INVALID_ARGUMENT") {
  const result = cli(args);
  assert.notEqual(result.status, 0, args.join(" "));
  assert.equal(result.stdout, "");
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, code);
  return payload.error;
}

function revision(project) {
  const store = new ProjectStore(project);
  try {
    return store.info().revision;
  } finally {
    store.close();
  }
}

test("C1 --help列出只读与写入入口", () => {
  const help = success(["--help"]);
  assert.match(help.commands.list, /--project ROOT/u);
  assert.match(help.commands["enable|disable"], /--expected-revision N/u);
});

test("C2 enable P2写入confirmed事实，revision加一且list显示on", (t) => {
  const project = temporaryProject(t);
  const enabled = success([
    "enable", "--project", project, "--rule", "P2", "--input", "U-RULE",
    "--expected-revision", "2", "--actor", "用户", "--language", "中文",
  ]);
  assert.deepEqual(enabled, {
    revision: 3,
    rule: "P2",
    key: "rules.writingLanguage",
    value: '{"version":1,"enabled":true,"language":"中文"}',
  });
  const listed = success(["list", "--project", project]);
  assert.equal(listed.status, "ok");
  assert.equal(listed.rules[1].state, "on");
  assert.deepEqual(listed.rules[1].config, { language: "中文" });
  assert.match(listed.injection, /【P2 文档语言】/u);
});

test("C3 disable写入关闭值并显示off", (t) => {
  const project = temporaryProject(t);
  success([
    "enable", "--project", project, "--rule", "writing-language", "--input", "U-RULE",
    "--expected-revision", "2", "--actor", "用户", "--language", "中文",
  ]);
  const disabled = success([
    "disable", "--project", project, "--rule", "P2", "--input", "U-RULE",
    "--expected-revision", "3", "--actor", "用户",
  ]);
  assert.equal(disabled.revision, 4);
  assert.equal(disabled.value, '{"version":1,"enabled":false}');
  assert.equal(readProjectRules(project).rules[1].state, "off");
});

test("C4 observation输入不能确认事实且库revision不变", (t) => {
  const project = temporaryProject(t, [{ id: "O-RULE", kind: "observation" }]);
  const before = revision(project);
  failure([
    "enable", "--project", project, "--rule", "P1", "--input", "O-RULE",
    "--expected-revision", "2", "--actor", "测试",
  ], "INVALID_STATE");
  assert.equal(revision(project), before);
  assert.equal(readProjectRules(project).rules[0].state, "off");
});

test("C5 过期修订号原样上报冲突且不写库", (t) => {
  const project = temporaryProject(t);
  failure([
    "enable", "--project", project, "--rule", "P1", "--input", "U-RULE",
    "--expected-revision", "1", "--actor", "测试",
  ], "STALE_REVISION");
  assert.equal(revision(project), 2);
});

test("C6 拒绝多余参数、未知规则、命令和选项", (t) => {
  const project = temporaryProject(t);
  failure([
    "enable", "--project", project, "--rule", "P1", "--input", "U-RULE",
    "--expected-revision", "2", "--actor", "测试", "--language", "中文",
  ]);
  failure([
    "enable", "--project", project, "--rule", "P9", "--input", "U-RULE",
    "--expected-revision", "2", "--actor", "测试",
  ]);
  failure(["unknown", "--project", project]);
  failure(["list", "--project", project, "--unknown", "x"]);
  assert.equal(revision(project), 2);
});
