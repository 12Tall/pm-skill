import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI = join(ROOT, "scripts", "release-notes.js");
const ROLES_CLI = join(ROOT, "src", "roles-cli.js");

function cleanEnvironment() {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) {
    if (key.startsWith("GIT_")) delete environment[key];
  }
  delete environment.NODE_OPTIONS;
  delete environment.NODE_TEST_CONTEXT;
  return environment;
}

function run(program, args, options = {}) {
  const result = spawnSync(program, args, {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? cleanEnvironment(),
    encoding: "utf8",
    timeout: options.timeout ?? 30_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  return result;
}

function git(fixture, args) {
  const result = run("git", ["-C", fixture.repo, ...args], {
    env: fixture.environment,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function repository(t) {
  const root = mkdtempSync(join(tmpdir(), "pm-release-notes-acceptance-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(home);
  mkdirSync(repo);
  const globalConfig = join(home, "gitconfig");
  writeFileSync(globalConfig, "");
  const fixture = {
    repo,
    next: 0,
    environment: {
      ...cleanEnvironment(),
      HOME: home,
      XDG_CONFIG_HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
      LANG: "C",
    },
  };
  git(fixture, ["init", "-q", "-b", "main"]);
  git(fixture, ["config", "user.name", "Release Notes Tester"]);
  git(fixture, ["config", "user.email", "release-notes@example.invalid"]);
  git(fixture, ["config", "commit.gpgsign", "false"]);
  return fixture;
}

function commit(fixture, subject) {
  fixture.next += 1;
  const path = join(fixture.repo, "history.txt");
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${fixture.next}\n`);
  git(fixture, ["add", "history.txt"]);
  git(fixture, ["commit", "-q", "--no-gpg-sign", "-m", subject]);
  return git(fixture, ["rev-parse", "HEAD"]);
}

function notes(fixture, args, expectedStatus = 0) {
  const result = run(process.execPath, [CLI, "--repo", fixture.repo, ...args], {
    env: fixture.environment,
    timeout: 60_000,
  });
  assert.equal(result.status, expectedStatus, result.stderr);
  if (expectedStatus === 0) {
    assert.equal(result.stderr, "");
    assert.ok(result.stdout.endsWith("\n"));
  }
  return result;
}

function splitRow(line) {
  const cells = [];
  let cell = "";
  for (let index = 1; index < line.length - 1; index += 1) {
    const character = line[index];
    if (character === "\\" && line[index + 1] === "|") {
      cell += "|";
      index += 1;
    } else if (character === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += character;
    }
  }
  cells.push(cell.trim());
  return cells;
}

function groupRows(markdown, heading) {
  const lines = markdown.trimEnd().split("\n");
  const start = lines.findIndex((line) => line === heading);
  assert.notEqual(start, -1, `missing heading: ${heading}`);
  const rows = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.startsWith("## ")) break;
    if (!line.startsWith("|")) continue;
    const cells = splitRow(line);
    if (cells[0] === "提交" || /^-+$/u.test(cells[0])) continue;
    rows.push({
      sha: cells[0].replaceAll("`", ""),
      scope: cells[1],
      text: cells[2],
    });
  }
  return rows;
}

function allGroupRows(markdown) {
  const headings = [...markdown.matchAll(/^## (新功能|修复|文档|其它)（\d+）$/gmu)];
  return headings.flatMap((match) => groupRows(markdown, match[0]));
}

test("R1 CLI groups conventional and plain commits exactly in commit order", (t) => {
  const fixture = repository(t);
  const entries = [
    ["feat(a): x", "feature", "a", "x"],
    ["fix: y", "fix", "—", "y"],
    ["docs: z", "docs", "—", "z"],
    ["test: t", "other", "—", "t"],
    ["plain subject", "other", "—", "plain subject"],
    ["feat!: breaking", "feature", "—", "breaking"],
  ];
  const shas = entries.map(([subject]) => commit(fixture, subject));
  const markdown = notes(fixture, ["--to", "HEAD", "--tag", "v-test"]).stdout;

  assert.match(markdown, /^# v-test\n/u);
  assert.ok(markdown.includes("| 提交 | 上一版 | 改动文件数 | 提交数 |"));
  assert.deepEqual(
    [...markdown.matchAll(/^## (新功能|修复|文档|其它)（(\d+)）$/gmu)].map(
      (match) => [match[1], Number(match[2])],
    ),
    [["新功能", 2], ["修复", 1], ["文档", 1], ["其它", 2]],
  );
  assert.deepEqual(groupRows(markdown, "## 新功能（2）"), [
    { sha: shas[0].slice(0, 12), scope: "a", text: "x" },
    { sha: shas[5].slice(0, 12), scope: "—", text: "breaking" },
  ]);
  assert.deepEqual(groupRows(markdown, "## 修复（1）"), [
    { sha: shas[1].slice(0, 12), scope: "—", text: "y" },
  ]);
  assert.deepEqual(groupRows(markdown, "## 文档（1）"), [
    { sha: shas[2].slice(0, 12), scope: "—", text: "z" },
  ]);
  assert.deepEqual(groupRows(markdown, "## 其它（2）"), [
    { sha: shas[3].slice(0, 12), scope: "—", text: "t" },
    { sha: shas[4].slice(0, 12), scope: "—", text: "plain subject" },
  ]);
  assert.ok(markdown.endsWith("由提交标题自动生成，效果未另行核验。\n"));
});

test("R2 CLI lists all 150 commits after --from without omission", (t) => {
  const fixture = repository(t);
  const baseline = commit(fixture, "baseline");
  const expected = [];
  for (let index = 1; index <= 150; index += 1) {
    const text = `item-${String(index).padStart(3, "0")}`;
    expected.push({
      sha: commit(fixture, `test: ${text}`).slice(0, 12),
      scope: "—",
      text,
    });
  }
  const markdown = notes(fixture, ["--from", baseline, "--to", "HEAD"]).stdout;
  assert.match(markdown, /^## 其它（150）$/mu);
  assert.deepEqual(groupRows(markdown, "## 其它（150）"), expected);
  assert.equal(markdown.includes("省略"), false);
});

test("R3 omitting --from includes the whole reachable history", (t) => {
  const fixture = repository(t);
  const first = commit(fixture, "feat: first");
  const second = commit(fixture, "fix: second");
  const third = commit(fixture, "docs: third");
  const markdown = notes(fixture, ["--to", "HEAD"]).stdout;
  assert.match(markdown, new RegExp(`^# ${third.slice(0, 12)}\\n`, "u"));
  assert.deepEqual(allGroupRows(markdown), [
    { sha: first.slice(0, 12), scope: "—", text: "first" },
    { sha: second.slice(0, 12), scope: "—", text: "second" },
    { sha: third.slice(0, 12), scope: "—", text: "third" },
  ]);
});

test("R4 pipe cells are escaped and long subjects are never truncated", (t) => {
  const fixture = repository(t);
  const pipeText = "left | right";
  const longText = `long-${"abcdefghij".repeat(80)}-end`;
  commit(fixture, `feat(ui): ${pipeText}`);
  commit(fixture, `fix: ${longText}`);
  const markdown = notes(fixture, ["--to", "HEAD"]).stdout;

  assert.ok(markdown.includes("left \\| right"));
  assert.equal(markdown.includes(pipeText), false);
  assert.ok(markdown.includes(longText));
  assert.deepEqual(groupRows(markdown, "## 新功能（1）")[0].text, pipeText);
  assert.deepEqual(groupRows(markdown, "## 修复（1）")[0].text, longText);
});

test("R5 identical --from and --to reports an empty range", (t) => {
  const fixture = repository(t);
  const head = commit(fixture, "feat: existing");
  const markdown = notes(fixture, ["--from", head, "--to", head]).stdout;
  assert.ok(markdown.includes("无新增提交。"));
  assert.equal(markdown.includes("## "), false);
  assert.equal(allGroupRows(markdown).length, 0);
});

test("R6 a bad ref exits one with JSON stderr and empty stdout", (t) => {
  const fixture = repository(t);
  commit(fixture, "initial");
  const result = notes(fixture, ["--to", "definitely-not-a-ref"], 1);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.endsWith("\n"));
  const payload = JSON.parse(result.stderr);
  assert.equal(typeof payload.error, "object");
  assert.equal(typeof payload.error.code, "string");
  assert.equal(typeof payload.error.message, "string");
});

test("R7 capability card exposes the release-notes command", () => {
  const result = run(process.execPath, [ROLES_CLI, "cap", "--id", "git.release-notes"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const payload = JSON.parse(result.stdout);
  assert.equal(
    payload.run,
    `node ${ROOT}/scripts/release-notes.js --repo DIR --to REF [--from REF] [--tag TAG]`,
  );
});

// Added by the main agent after review round 1 (medium): versioned releases
// use annotated tags; --from/--to must accept them.
test("R8 annotated tags are accepted for --from and --to", (t) => {
  const fixture = repository(t);
  commit(fixture, "feat: first");
  git(fixture, ["tag", "-a", "v1", "-m", "release v1"]);
  commit(fixture, "fix: second");
  git(fixture, ["tag", "-a", "v2", "-m", "release v2"]);
  const markdown = notes(fixture, ["--from", "v1", "--to", "v2"]).stdout;
  assert.ok(markdown.includes("fix") || markdown.includes("second"));
  assert.ok(markdown.includes("## 修复（1）"));
  assert.equal(markdown.includes("first"), false);
});
