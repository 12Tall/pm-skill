import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const projectCli = join(repoRoot, "src", "project-cli.js");
const cleanupCli = join(repoRoot, "src", "cleanup-cli.js");
const DAY = 24 * 60 * 60 * 1000;

function run(script, args, env) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

function jsonRun(script, args, env) {
  const result = run(script, args, env);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function fixture(t, name = "清理测试") {
  const base = mkdtempSync(join(tmpdir(), "pm-cleanup-"));
  const root = join(base, "project");
  const state = join(realpathSync(base), "state");
  mkdirSync(root);
  mkdirSync(state);
  const env = { PM_SKILL_STATE_DIR: state };
  jsonRun(projectCli, ["init", "--project", root, "--name", name, "--objective", "验证安全预览"], env);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, root: realpathSync(root), state, env };
}

function put(path, content, ageDays) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  const when = new Date(Date.now() - ageDays * DAY);
  utimesSync(path, when, when);
  return path;
}

function cacheDir({ root, state }) {
  const project = createHash("sha256").update(realpathSync(root)).digest("hex").slice(0, 32);
  return join(state, "test-cache", project);
}

function preview(fx, extra = []) {
  return jsonRun(cleanupCli, ["preview", "--project", fx.root, ...extra], fx.env);
}

function itemNames(output) {
  return output.items.map((item) => [item.kind, basename(item.path)]);
}

function addProtectedVerification(fx, artifact) {
  jsonRun(projectCli, [
    "capture", "--project", fx.root, "--label", "feature", "--text", "保护清理结果",
    "--id", "U-CLEAN-PROTECT", "--by", "user", "--actor", "tester", "--reason", "测试准备",
  ], fx.env);
  const batch = {
    expectedRevision: 2,
    actor: "tester",
    reason: "登记受保护核验产物",
    changes: [
      {
        op: "constraint.add",
        id: "C-CLEAN-PROTECT",
        title: "保护核验产物",
        rule: "核验引用的产物不得清理",
        scope: "清理预览",
        forbidden: "列为候选",
        verification: "检查预览输出",
        status: "confirmed",
        sourceInputId: "U-CLEAN-PROTECT",
        confirmedInputId: "U-CLEAN-PROTECT",
        nodeIds: [],
      },
      {
        op: "verification.add",
        id: "V-CLEAN-PROTECT",
        constraintId: "C-CLEAN-PROTECT",
        artifact,
        artifactSha256: "0".repeat(64),
        method: "测试",
        exitCode: 1,
        result: "fail",
        platform: `${process.platform}-${process.arch}`,
        executor: "local-node",
        details: "仅用于验证清理保护",
      },
    ],
  };
  const file = join(fx.base, "batch.json");
  writeFileSync(file, `${JSON.stringify(batch)}\n`);
  jsonRun(projectCli, ["apply", "--project", fx.root, "--file", file], fx.env);
}

test("preview 仅列出四类过期直属文件，并隔离其它项目缓存", (t) => {
  const fx = fixture(t);
  const other = fixture(t, "其它项目");
  const key = `${"a".repeat(64)}.json`;
  const files = [
    [join(cacheDir(fx), key), "cache", "缓存"],
    [join(fx.root, ".pm/sessions/a.closed.jsonl"), "session", "会话"],
    [join(fx.root, ".pm/tmp/a.tmp"), "intermediate", "中间"],
    [join(fx.root, ".pm/results/a.result"), "result", "结果"],
  ];
  for (const [path, , content] of files) put(path, content, 31);
  put(join(cacheDir(other), `${"b".repeat(64)}.json`), "other", 31);
  put(join(fx.root, ".pm/sessions/latest.closed.jsonl"), "latest-session", 29);
  put(join(fx.root, ".pm/results/latest.result"), "latest-result", 29);
  put(join(fx.root, ".pm/tmp/recent.tmp"), "recent", 29);
  put(join(fx.root, ".pm/tmp/ignored.txt"), "ignored", 60);
  put(join(fx.root, ".pm/tmp/nested/deep.tmp"), "nested", 60);

  const output = preview(fx);
  assert.match(output.digest, /^[a-f0-9]{64}$/u);
  assert.equal(output.count, 4);
  assert.equal(output.bytes, files.reduce((sum, [path]) => sum + lstatSync(path).size, 0));
  assert.deepEqual(new Set(itemNames(output).map(([kind]) => kind)), new Set(["cache", "session", "intermediate", "result"]));
  assert.deepEqual(new Set(itemNames(output).map(([, name]) => name)), new Set([key, "a.closed.jsonl", "a.tmp", "a.result"]));
  assert.ok(output.items.every((item) => Number.isInteger(item.bytes) && item.bytes > 0));
});

test("preview 保护硬链接、锁、核验产物，并为会话与结果保留最新一份", (t) => {
  const fx = fixture(t);
  const old = 60;
  put(join(fx.root, ".pm/sessions/old.closed.jsonl"), "old-session", old);
  put(join(fx.root, ".pm/sessions/latest.closed.jsonl"), "latest-session", 40);
  put(join(fx.root, ".pm/results/protected.result"), "protected", 70);
  put(join(fx.root, ".pm/results/candidate.result"), "candidate", 60);
  put(join(fx.root, ".pm/results/latest.result"), "latest", 40);
  put(join(fx.root, ".pm/tmp/locked.tmp"), "locked", old);
  put(join(fx.root, ".pm/tmp/locked.tmp.lock"), "lock", old);
  const linked = put(join(fx.root, ".pm/tmp/linked.tmp"), "linked", old);
  linkSync(linked, join(fx.base, "second-link"));
  addProtectedVerification(fx, ".pm/results/protected.result");

  const output = preview(fx, ["--days", "30"]);
  assert.deepEqual(itemNames(output), [
    ["result", "candidate.result"],
    ["session", "old.closed.jsonl"],
  ]);
});

test("preview 拒绝符号链接目录链，且成功预览无副作用并保持摘要确定", (t) => {
  const fx = fixture(t);
  const target = join(fx.base, "outside-tmp");
  mkdirSync(target);
  const tmpPath = join(fx.root, ".pm/tmp");
  symlinkSync(target, tmpPath, process.platform === "win32" ? "junction" : "dir");
  const refused = run(cleanupCli, ["preview", "--project", fx.root], fx.env);
  assert.notEqual(refused.status, 0);
  assert.match(`${refused.stdout}\n${refused.stderr}`, /unsafe|symbolic|符号|安全/iu);

  rmSync(tmpPath, { force: true });
  const candidate = put(join(tmpPath, "stable.tmp"), "stable", 31);
  const db = join(fx.root, ".pm/project.sqlite");
  const before = { db: lstatSync(db), content: readFileSync(candidate), cacheExists: existsSync(cacheDir(fx)) };
  const first = preview(fx);
  const second = preview(fx);
  const after = lstatSync(db);
  assert.deepEqual(second, first);
  assert.equal(after.size, before.db.size);
  assert.equal(after.mtimeMs, before.db.mtimeMs);
  assert.deepEqual(readFileSync(candidate), before.content);
  assert.equal(existsSync(cacheDir(fx)), before.cacheExists);

  const displaced = join(tmpPath, "ignored.bin");
  const stat = lstatSync(candidate);
  renameSync(candidate, displaced);
  writeFileSync(candidate, "stable");
  utimesSync(candidate, stat.atime, stat.mtime);
  const replaced = preview(fx);
  assert.notEqual(replaced.digest, first.digest, "摘要应绑定文件身份元数据");
  assert.deepEqual(replaced.items, first.items);

});

test("preview 校验 days 范围、整数和必填项目", (t) => {
  const fx = fixture(t);
  for (const value of ["0", "36501", "1.5", "nope"]) {
    const result = run(cleanupCli, ["preview", "--project", fx.root, "--days", value], fx.env);
    assert.notEqual(result.status, 0, `days=${value}`);
    const text = `${result.stdout}\n${result.stderr}`;
    assert.match(text, /1/u);
    assert.match(text, /36500/u);
  }
  const missing = run(cleanupCli, ["preview"], fx.env);
  assert.notEqual(missing.status, 0);
  assert.match(`${missing.stdout}\n${missing.stderr}`, /project|required|必填/iu);

  const uninitialized = join(fx.base, "uninitialized");
  mkdirSync(uninitialized);
  const result = run(cleanupCli, ["preview", "--project", uninitialized], fx.env);
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /initial|project|初始化|项目/iu);
});

test("预览摘要不受确认原话影响，新增证据或文件锁会阻止旧清单执行", (t) => {
  const fx = fixture(t);
  const file = put(join(fx.root, ".pm/tmp/check.tmp"), "内容", 45);
  const prior = preview(fx);
  jsonRun(projectCli, ["capture", "--project", fx.root, "--label", "other", "--text", "同意清理"], fx.env);
  assert.equal(preview(fx).digest, prior.digest);
  put(file + ".lock", "", 1);
  const args = ["apply", "--project", fx.root, "--approve", prior.digest];
  assert.notEqual(run(cleanupCli, args, fx.env).status, 0);
  rmSync(file + ".lock");
  const batch = join(fx.base, "evidence.json");
  writeFileSync(batch, JSON.stringify({
    expectedRevision: 2, actor: "tester", reason: "保护任务证据",
    changes: [{ op: "node.add", id: "N", title: "留档", evidence: "核验见 .pm\\tmp\\check.tmp" }],
  }));
  jsonRun(projectCli, ["apply", "--project", fx.root, "--file", batch], fx.env);
  assert.equal(preview(fx).count, 0);
  assert.notEqual(run(cleanupCli, args, fx.env).status, 0);
  assert.equal(readFileSync(file, "utf8"), "内容");
});

test("默认摘要只列前20项，完整清单和默认预览共用同一摘要", (t) => {
  const fx = fixture(t);
  for (let n = 0; n < 24; n++) put(join(fx.root, ".pm/cache", n + ".cache"), "缓存", 40);
  const summary = preview(fx);
  const all = preview(fx, ["--list"]);
  assert.equal(summary.count, 24);
  assert.equal(summary.items.length, 20);
  assert.equal(all.items.length, 24);
  assert.equal(summary.digest, all.digest);
});
