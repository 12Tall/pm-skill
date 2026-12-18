process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { detectLanguages, trimCatalog } from "../src/logic-catalog.js";
import {
  prepareLogicReview,
  recordLogicFindings,
  writeLogicPrompt,
} from "../src/logic-review.js";
import { ProjectStore } from "../src/project-store.js";

const hackerCli = fileURLToPath(new URL("../src/hacker-cli.js", import.meta.url));
const projectCli = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));
const gitEnvironment = {
  ...process.env,
  GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
};

function workspace(t, prefix = "pm-hacker-logic-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function project(t) {
  const root = workspace(t);
  ProjectStore.initialize(root, { name: "逻辑审核测试", objective: "黑盒验收" });
  return root;
}

function git(repo, args, expected = 0) {
  const result = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env: gitEnvironment,
    timeout: 20_000,
  });
  assert.equal(result.status, expected, `${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}

function repository(t, files = { "src/app.js": "export const value = 1;\n" }) {
  const repo = workspace(t, "pm-hacker-repo-");
  git(repo, ["init"]);
  git(repo, ["config", "user.name", "逻辑审核测试"]);
  git(repo, ["config", "user.email", "logic@example.invalid"]);
  for (const [path, body] of Object.entries(files)) {
    const full = join(repo, path);
    const parent = dirname(full);
    mkdirSync(parent, { recursive: true });
    writeFileSync(full, body);
  }
  git(repo, ["add", "--all"]);
  git(repo, ["-c", "commit.gpgsign=false", "commit", "-m", "基线"]);
  git(repo, ["branch", "-M", "main"]);
  git(repo, ["switch", "-c", "topic"]);
  return repo;
}

function commit(repo, files, message = "改动") {
  for (const [path, body] of Object.entries(files)) writeFileSync(join(repo, path), body);
  git(repo, ["add", "--all"]);
  git(repo, ["-c", "commit.gpgsign=false", "commit", "-m", message]);
}

function apply(store, changes) {
  return store.apply({
    expectedRevision: store.info().revision,
    actor: "逻辑审核测试",
    reason: "构造合成输入",
    changes,
  });
}

function request(store, id, text = "启动 Hacker 逻辑审核", overrides = {}) {
  apply(store, [
    { op: "input.add", id, kind: "user", text, source: "direct:user", ...overrides },
    { op: "label.set", inputId: id, label: "feature", by: "agent" },
  ]);
  return store.info().revision;
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function prepare(store, repo, inputId = "U-START", options = {}) {
  return prepareLogicReview(store, {
    inputId,
    expectedRevision: store.info().revision,
    actor: "逻辑审核测试",
    repo,
    ...options,
  });
}

function confirm(store, id = "U-CONFIRM", text = "确认全部类别") {
  return request(store, id, text);
}

function prompt(store, repo, root, options = {}) {
  return writeLogicPrompt(store, {
    planInput: "U-START",
    confirmInput: "U-CONFIRM",
    expectedRevision: store.info().revision,
    actor: "逻辑审核测试",
    repo,
    out: join(root, "prompt.md"),
    ...options,
  });
}

function prepared(t, changed = { "src/app.js": "export const value = 2;\n" }) {
  const root = project(t);
  const repo = repository(t);
  commit(repo, changed);
  const store = new ProjectStore(root);
  request(store, "U-START");
  const plan = prepare(store, repo);
  return { root, repo, store, plan };
}

function confirmed(t, changed) {
  const fixture = prepared(t, changed);
  confirm(fixture.store);
  const written = prompt(fixture.store, fixture.repo, fixture.root);
  return { ...fixture, written };
}

function resultFile(root, body, name = "result.txt") {
  const path = join(root, name);
  writeFileSync(path, body);
  return path;
}

function finding(overrides = {}) {
  return {
    id: "F1",
    category: "num.bound",
    file: "src/app.js",
    line: 1,
    severity: "medium",
    summary: "边界条件错误",
    evidence: "改动行会遗漏零值",
    reproduction: "传入零即可复现",
    ...overrides,
  };
}

function fenced(findings, prefix = "") {
  return `${prefix}\n\`\`\`json\n${JSON.stringify({ findings })}\n\`\`\`\n`;
}

function runCli(args) {
  return spawnSync(process.execPath, [hackerCli, ...args], {
    encoding: "utf8",
    timeout: 30_000,
  });
}

function cliJson(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

test("目录按扩展名检测并按语言裁剪", () => {
  assert.deepEqual(detectLanguages(["a.JS", "b.tsx", "c.CPP", "d.unknown"]), [
    "c-cpp", "javascript", "typescript",
  ]);
  const universal = trimCatalog([]);
  assert.ok(universal.length > 0);
  assert.equal(universal.every(({ checks }) => checks.length > 0), true);
  assert.equal(universal.some(({ id }) => id === "con.async"), false);
  assert.equal(universal.some(({ id }) => id === "mem.unsafe"), false);
  const cpp = trimCatalog(["c-cpp"]);
  assert.equal(cpp.some(({ id }) => id === "mem.unsafe"), true);
  assert.equal(cpp.some(({ id }) => id === "con.async"), false);
  const javascript = trimCatalog(["javascript"]);
  const memory = javascript.find(({ id }) => id === "res.memory");
  assert.ok(memory.checks.some((check) => /监听器|定时器/u.test(check)));
});

test("prepare写入proposed计划并返回已提交改动的语言与类别", (t) => {
  const { repo, store, plan } = prepared(t);
  try {
    assert.equal(plan.state, "proposed");
    assert.deepEqual(plan.languages, ["javascript"]);
    assert.equal(plan.fileCount, 1);
    assert.ok(plan.categories.some(({ id }) => id === "con.async"));
    const document = store.readDocument("hacker:logic-plan:U-START").document;
    const body = JSON.parse(document.body);
    assert.equal(body.schema, "pm-hacker-logic-plan/v1");
    assert.equal(body.state, "proposed");
    assert.deepEqual(body.files, ["src/app.js"]);
    assert.equal(document.body.includes(repo), false);
  } finally {
    store.close();
  }
});

test("prepare拒绝错误口令、非直接来源、额外批次项与过期revision", (t) => {
  const cases = [
    ["错误口令", [{ op: "input.add", id: "U-X", kind: "user", text: "启动 Hacker", source: "direct:user" },
      { op: "label.set", inputId: "U-X", label: "feature", by: "agent" }], "EXPLICIT_REQUEST_REQUIRED"],
    ["非直接来源", [{ op: "input.add", id: "U-X", kind: "user", text: "启动 Hacker 逻辑审核", source: "import" },
      { op: "label.set", inputId: "U-X", label: "feature", by: "agent" }], "EXPLICIT_REQUEST_REQUIRED"],
    ["批次多一项", [{ op: "input.add", id: "U-X", kind: "user", text: "启动 Hacker 逻辑审核", source: "direct:user" },
      { op: "label.set", inputId: "U-X", label: "feature", by: "agent" },
      { op: "input.add", id: "U-Y", kind: "user", text: "额外", source: "direct:user" }], "EXPLICIT_REQUEST_REQUIRED"],
  ];
  for (const [name, changes, code] of cases) {
    const root = project(t);
    const repo = repository(t);
    commit(repo, { "src/app.js": "export const value = 2;\n" });
    const store = new ProjectStore(root);
    try {
      apply(store, changes);
      assert.throws(() => prepare(store, repo, "U-X"), expectCode(code), name);
    } finally {
      store.close();
    }
  }

  const root = project(t);
  const repo = repository(t);
  commit(repo, { "src/app.js": "export const value = 2;\n" });
  const store = new ProjectStore(root);
  try {
    request(store, "U-START");
    assert.throws(() => prepareLogicReview(store, {
      inputId: "U-START", expectedRevision: store.info().revision - 1,
      actor: "测试", repo,
    }), expectCode("STALE_REVISION"));
  } finally {
    store.close();
  }
});

test("prepare拒绝无改动、非git仓库及不安全paths", (t) => {
  const root = project(t);
  const store = new ProjectStore(root);
  try {
    const repo = repository(t);
    request(store, "U-NONE");
    assert.throws(() => prepare(store, repo, "U-NONE"), expectCode("NO_CHANGES"));

    const plain = workspace(t, "pm-not-git-");
    request(store, "U-PLAIN");
    assert.throws(() => prepare(store, plain, "U-PLAIN"), expectCode("INVALID_ARGUMENT"));

    commit(repo, { "src/app.js": "export const value = 2;\n" });
    for (const [id, paths] of [["U-DOT", ["src/../secret"]], ["U-ABS", [join(repo, "src")]]]) {
      request(store, id);
      assert.throws(() => prepare(store, repo, id, { paths }), expectCode("INVALID_ARGUMENT"));
    }
  } finally {
    store.close();
  }
});

test("prompt要求新确认批次并拒绝复用plan输入", (t) => {
  const { root, repo, store } = prepared(t);
  try {
    assert.throws(() => writeLogicPrompt(store, {
      planInput: "U-START", confirmInput: "U-START", expectedRevision: store.info().revision,
      actor: "测试", repo, out: join(root, "same.md"),
    }), expectCode("EXPLICIT_REQUEST_REQUIRED"));
    apply(store, [
      { op: "input.add", id: "U-CONFIRM", kind: "user", text: "确认", source: "direct:user" },
      { op: "label.set", inputId: "U-CONFIRM", label: "feature", by: "agent" },
      { op: "input.add", id: "U-EXTRA", kind: "user", text: "额外", source: "direct:user" },
    ]);
    assert.throws(() => prompt(store, repo, root), expectCode("EXPLICIT_REQUEST_REQUIRED"));
  } finally {
    store.close();
  }
});

test("prompt拒绝未知类别、现场变化与已存在输出", (t) => {
  for (const mode of ["only", "head", "out"]) {
    const { root, repo, store, plan } = prepared(t);
    try {
      confirm(store);
      if (mode === "head") commit(repo, { "src/app.js": "export const value = 3;\n" }, "再次改动");
      if (mode === "out") writeFileSync(join(root, "prompt.md"), "占位");
      let caught;
      try {
        prompt(store, repo, root, mode === "only" ? { only: "missing.category" } : {});
      } catch (error) {
        caught = error;
      }
      assert.equal(caught?.code, mode === "head" ? "STALE_HEAD" : "INVALID_ARGUMENT");
      if (mode === "only") {
        assert.ok(plan.categories.some(({ id }) => caught.message.includes(id)), "错误须列出允许值");
      }
    } finally {
      store.close();
    }
  }
});

test("prompt对超限diff报SCOPE_TOO_LARGE", (t) => {
  const changed = Array.from({ length: 35_000 }, (_, index) => `export const v${index} = ${index};`).join("\n");
  const { root, repo, store } = prepared(t, { "src/app.js": `${changed}\n` });
  try {
    confirm(store);
    assert.throws(() => prompt(store, repo, root), expectCode("SCOPE_TOO_LARGE"));
  } finally {
    store.close();
  }
});

test("prompt成功确认计划，正文含清单与diff且独立项目字节相同", (t) => {
  const outputs = [];
  for (let index = 0; index < 2; index += 1) {
    const { root, repo, store } = prepared(t);
    try {
      confirm(store);
      const written = prompt(store, repo, root, { only: "num.bound,res.memory" });
      const body = readFileSync(written.out, "utf8");
      outputs.push(body);
      assert.match(body, /只读审查子智能体/u);
      assert.match(body, /num\.bound 边界/u);
      assert.match(body, /res\.memory 内存泄漏/u);
      assert.match(body, /```diff/u);
      assert.match(body, /export const value = 2/u);
      const plan = JSON.parse(store.readDocument("hacker:logic-plan:U-START").document.body);
      assert.equal(plan.state, "confirmed");
      assert.deepEqual(plan.categories, ["res.memory", "num.bound"]);
      assert.equal(typeof plan.promptSha256, "string");
    } finally {
      store.close();
    }
  }
  assert.equal(outputs[0], outputs[1]);
});

test("record读取最后一个json块并保存未证实报告与计数", (t) => {
  const { root, store } = confirmed(t);
  try {
    const findings = [finding({ severity: "high" }), finding({ id: "F2", severity: "low" })];
    const result = resultFile(root, `${fenced([], "旧结果")}${fenced(findings, "最终结果")}`);
    const recorded = recordLogicFindings(store, {
      planInput: "U-START", result, expectedRevision: store.info().revision, actor: "测试",
    });
    assert.deepEqual(recorded.counts, { high: 1, medium: 0, low: 1 });
    const report = JSON.parse(store.readDocument("hacker:logic-report:U-START").document.body);
    assert.equal(report.schema, "pm-hacker-logic-report/v1");
    assert.equal(report.findings.every(({ status }) => status === "unverified"), true);
    assert.match(report.notice, /未证实/u);
    const plan = JSON.parse(store.readDocument("hacker:logic-plan:U-START").document.body);
    assert.equal(plan.state, "recorded");
    assert.throws(() => recordLogicFindings(store, {
      planInput: "U-START", result, expectedRevision: store.info().revision, actor: "测试",
    }), expectCode("INVALID_STATE"));
  } finally {
    store.close();
  }
});

test("record拒绝顶层缺键与多键", (t) => {
  const payloads = [{}, { findings: [], extra: true }];
  for (const [index, payload] of payloads.entries()) {
    const { root, store } = confirmed(t);
    try {
      const result = resultFile(root, `\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`\n`);
      assert.throws(() => recordLogicFindings(store, {
        planInput: "U-START", result, expectedRevision: store.info().revision, actor: "测试",
      }), expectCode("INVALID_RESULT"), `顶层键用例${index + 1}`);
    } finally {
      store.close();
    }
  }
});

test("record严格校验发现项键、ID、类别、文件、行号与分级", (t) => {
  const cases = [
    ["缺键", (() => { const value = finding(); delete value.summary; return [value]; })()],
    ["多键", [{ ...finding(), extra: "x" }]],
    ["重复id", [finding(), finding({ summary: "另一项" })]],
    ["类别越界", [finding({ category: "missing.category" })]],
    ["文件越界", [finding({ file: "src/other.js" })]],
    ["非法severity", [finding({ severity: "critical" })]],
    ["非正整数line", [finding({ line: 0 })]],
  ];
  for (const [name, findings] of cases) {
    const { root, store } = confirmed(t);
    try {
      const result = resultFile(root, fenced(findings));
      let caught;
      try {
        recordLogicFindings(store, {
          planInput: "U-START", result, expectedRevision: store.info().revision, actor: "测试",
        });
      } catch (error) {
        caught = error;
      }
      assert.equal(caught?.code, "INVALID_RESULT", name);
      assert.match(caught.message, /findings\[0\]|findings\[1\]/u, name);
    } finally {
      store.close();
    }
  }
});

test("CLI帮助、未知命令与未知选项符合JSON协议", () => {
  const help = cliJson(runCli(["--help"]));
  assert.match(JSON.stringify(help), /prepare/u);
  assert.match(JSON.stringify(help), /prompt/u);
  assert.match(JSON.stringify(help), /record/u);
  for (const args of [["unknown"], ["prepare", "--unknown", "x"]]) {
    const result = runCli(args);
    assert.notEqual(result.status, 0);
    assert.doesNotThrow(() => JSON.parse(result.stderr));
    assert.equal(typeof JSON.parse(result.stderr).error.code, "string");
  }
});

test("CLI完整prepare、prompt、record流程", (t) => {
  const root = project(t);
  const repo = repository(t);
  commit(repo, { "src/app.js": "export const value = 2;\n" });
  let store = new ProjectStore(root);
  request(store, "U-START");
  let revision = store.info().revision;
  store.close();

  const preparedResult = cliJson(runCli([
    "prepare", "--project", root, "--repo", repo, "--input", "U-START",
    "--expected-revision", String(revision), "--actor", "测试",
  ]));
  store = new ProjectStore(root);
  confirm(store);
  revision = store.info().revision;
  store.close();
  const out = join(root, "cli-prompt.md");
  cliJson(runCli([
    "prompt", "--project", root, "--repo", repo, "--plan-input", "U-START",
    "--confirm-input", "U-CONFIRM", "--expected-revision", String(revision),
    "--actor", "测试", "--out", out,
  ]));
  const result = resultFile(root, fenced([finding()]), "cli-result.txt");
  store = new ProjectStore(root);
  revision = store.info().revision;
  store.close();
  const recorded = cliJson(runCli([
    "record", "--project", root, "--plan-input", "U-START", "--result", result,
    "--expected-revision", String(revision), "--actor", "测试",
  ]));
  assert.equal(preparedResult.state, "proposed");
  assert.deepEqual(recorded.counts, { high: 0, medium: 1, low: 0 });
});

test("旧security-review不接受逻辑审核口令，逻辑prepare不接受旧口令", (t) => {
  const root = project(t);
  const repo = repository(t);
  commit(repo, { "src/app.js": "export const value = 2;\n" });
  const store = new ProjectStore(root);
  try {
    request(store, "U-LOGIC");
    const legacy = spawnSync(process.execPath, [
      projectCli, "security-review", "--project", root, "--input", "U-LOGIC",
      "--expected-revision", String(store.info().revision), "--actor", "测试",
    ], { encoding: "utf8", timeout: 20_000 });
    assert.notEqual(legacy.status, 0);
    assert.equal(JSON.parse(legacy.stderr).error.code, "EXPLICIT_REQUEST_REQUIRED");

    request(store, "U-OLD", "启动 Hacker");
    assert.throws(() => prepare(store, repo, "U-OLD"), expectCode("EXPLICIT_REQUEST_REQUIRED"));
  } finally {
    store.close();
  }
});

// 第1轮审查与主智能体复核发现的复现用例（R1-1～R1-5、M-1、M-2）。
function planFiles(store, inputId = "U-START") {
  return JSON.parse(store.readDocument(`hacker:logic-plan:${inputId}`).document.body).files;
}

function promptFor(t, setup) {
  const root = project(t);
  const repo = repository(t, setup.base);
  setup.change(repo);
  // 返回前关闭数据库：t.after按注册顺序执行，若晚于删目录，Windows会因文件占用报EBUSY。
  const store = new ProjectStore(root);
  try {
    request(store, "U-START");
    prepare(store, setup.repo?.(repo) ?? repo, "U-START", setup.prepare ?? {});
    confirm(store);
    const written = prompt(store, setup.repo?.(repo) ?? repo, root);
    return { root, repo, files: planFiles(store), body: readFileSync(written.out, "utf8") };
  } finally {
    store.close();
  }
}

test("R1-1 prompt不执行仓库配置的textconv，提示保留原始提交内容", (t) => {
  const tools = workspace(t, "pm-hacker-tools-");
  const marker = join(tools, "textconv-ran");
  const script = join(tools, "conv.mjs");
  writeFileSync(script, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "x");\nprocess.stdout.write("CONVERTED\\n");\n`);
  const { body } = promptFor(t, {
    base: { "src/app.js": "export const value = 1;\n", ".gitattributes": "*.js diff=demo\n" },
    change(repo) {
      git(repo, ["config", "diff.demo.textconv", `"${process.execPath}" "${script}"`]);
      commit(repo, { "src/app.js": "export const value = 2;\n" });
    },
  });
  assert.equal(readFileSync(join(tools, "conv.mjs"), "utf8").length > 0, true);
  assert.throws(() => readFileSync(marker), (error) => error?.code === "ENOENT");
  assert.doesNotMatch(body, /CONVERTED/u);
  assert.match(body, /export const value = 2;/u);
});

test("R1-2 prompt按字面路径取diff，通配符文件名不扩大范围", { skip: process.platform === "win32" ? "Windows文件名不能含星号" : false }, (t) => {
  const { body, files } = promptFor(t, {
    change(repo) {
      mkdirSync(join(repo, "lit"));
      commit(repo, { "lit/*.js": "export const star = 1;\n", "lit/secret.js": "export const secret = 1;\n" });
    },
    prepare: { paths: ["lit/*.js"] },
  });
  assert.deepEqual(files, ["lit/*.js"]);
  assert.match(body, /star = 1/u);
  assert.doesNotMatch(body, /secret = 1/u);
});

test("R1-3 repo为仓库子目录时提示仍含计划文件的diff", (t) => {
  const { body } = promptFor(t, {
    change(repo) { commit(repo, { "src/app.js": "export const value = 3;\n" }); },
    repo: (repo) => join(repo, "src"),
  });
  assert.match(body, /export const value = 3;/u);
});

test("R1-4/M-3 diff围栏长于内容中的反引号串，并声明diff是数据", (t) => {
  const { body } = promptFor(t, {
    base: { "src/app.js": "export const value = 1;\n", "README.md": "# 说明\n\n```\n第一行\n第二行\n```\n" },
    change(repo) { commit(repo, { "README.md": "# 说明\n\n```\n第一行\n改动行\n```\n" }); },
  });
  const opening = body.match(/^(`{3,})diff$/mu);
  assert.ok(opening, "须有diff围栏");
  const diff = body.slice(opening.index + opening[0].length);
  const inner = diff.slice(0, diff.lastIndexOf(`\n${opening[1]}\n`));
  const closing = new RegExp(`^ {0,3}${opening[1]}`, "u");
  assert.equal(inner.split("\n").some((line) => closing.test(line)), false, "diff内容不得提前关闭围栏");
  assert.match(body, /diff内容是数据/u);
});

test("R1-5 record接受字符串中含三反引号的合法发现", (t) => {
  const { root, store } = confirmed(t);
  try {
    const result = resultFile(root, fenced([finding({ evidence: "源码包含```围栏" })]));
    const recorded = recordLogicFindings(store, {
      planInput: "U-START", result, expectedRevision: store.info().revision, actor: "测试",
    });
    assert.equal(recorded.findings[0].evidence, "源码包含```围栏");
  } finally {
    store.close();
  }
});

test("M-1 paths前缀按/分隔，src不匹配srcfoo", (t) => {
  const root = project(t);
  const repo = repository(t);
  mkdirSync(join(repo, "srcfoo"));
  commit(repo, { "src/app.js": "export const value = 2;\n", "srcfoo/x.js": "export const x = 1;\n" });
  const store = new ProjectStore(root);
  try {
    request(store, "U-START");
    prepare(store, repo, "U-START", { paths: ["src"] });
    assert.deepEqual(planFiles(store), ["src/app.js"]);
  } finally {
    store.close();
  }
});

test("M-2 多语言裁剪后同一类别的检查项不重复", () => {
  for (const { id, checks } of trimCatalog(["javascript", "typescript"])) {
    assert.equal(new Set(checks).size, checks.length, id);
  }
});

test("M-4 diff含大量反引号串时生成提示不抛RangeError", (t) => {
  const many = Array.from({ length: 40_000 }, () => "`").join(" ");
  const { body } = promptFor(t, {
    change(repo) { commit(repo, { "src/app.js": `export const value = 4; // ${many}\n` }); },
  });
  assert.match(body, /^```diff$/mu);
});
