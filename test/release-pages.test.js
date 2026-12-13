import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { CAPABILITIES } from "../src/capabilities.js";
import {
  DEFAULT_PAGES_DIR,
  RELEASE_PAGES_WORKFLOW,
  normalizePagesDir,
  releasePages,
  renderReleasePagesWorkflow,
} from "../src/release-pages.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const gitCli = resolve(root, "src/git-cli.js");
const rolesCli = resolve(root, "src/roles-cli.js");

function temporary(name) {
  return mkdtempSync(join(tmpdir(), `pm-release-pages-${name}-`));
}

function repository(name) {
  const path = temporary(name);
  mkdirSync(join(path, ".git"));
  return path;
}

function cli(args, options = {}) {
  return spawnSync(process.execPath, [gitCli, ...args], {
    cwd: options.cwd ?? root,
    input: options.input ?? "",
    encoding: "utf8",
    timeout: 10_000,
  });
}

function errorPayload(result, code = "INVALID_ARGUMENT") {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, code);
  return payload.error;
}

function extractRunBlocks(workflow) {
  const lines = workflow.split("\n");
  const blocks = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index] !== "        run: |") continue;
    const block = [];
    for (index += 1; index < lines.length; index += 1) {
      if (lines[index] === "" || lines[index].startsWith("          ")) {
        block.push(lines[index].slice(10));
        continue;
      }
      index -= 1;
      break;
    }
    blocks.push(block.join("\n"));
  }
  return blocks;
}

function bashAvailable() {
  const result = spawnSync("bash", ["--version"], { encoding: "utf8" });
  return result.error === undefined && result.status === 0;
}

function runBash(script, { cwd, env }) {
  return spawnSync("bash", ["-c", script], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 10_000,
  });
}

function writePage(path, marker) {
  writeFileSync(path, `<!doctype html>\n${marker}\n<html></html>\n`);
}

test("P1 renderer is deterministic and keeps expressions out of run blocks", () => {
  const first = renderReleasePagesWorkflow({ pagesDir: "progress" });
  const second = renderReleasePagesWorkflow({ pagesDir: "progress" });
  assert.equal(first, second);
  assert.equal(first.includes("\r"), false);
  assert.match(first, /[^\n]\n$/u);
  assert.equal(first.endsWith("\n\n"), false);
  assert.match(first, /^permissions: \{\}$/mu);
  assert.equal((first.match(/contents: write/gu) ?? []).length, 1);
  assert.match(first, /jobs:\n  attach:[\s\S]*?permissions:\n      contents: write/u);
  assert.match(first, /uses: actions\/checkout@[0-9a-f]{40}\n/u);
  assert.match(first, /persist-credentials: false/u);
  const blocks = extractRunBlocks(first);
  assert.equal(blocks.length, 2);
  for (const block of blocks) assert.equal(block.includes("${{"), false);
});

test("P2 html-dir defaults, renders, and rejects unsafe paths", () => {
  assert.equal(DEFAULT_PAGES_DIR, "progress");
  assert.equal(normalizePagesDir("docs/status"), "docs/status");
  assert.match(renderReleasePagesWorkflow({ pagesDir: "progress" }), /PAGES_DIR: 'progress'/u);
  assert.match(renderReleasePagesWorkflow({ pagesDir: "docs/status" }), /PAGES_DIR: 'docs\/status'/u);
  const invalid = [
    "", "/abs", "../x", "a/../b", "./a", ".github", ".pm", "a\\b",
    "a b", "a/", "a//b", "$(x)", "x'y", "a/b/c/d/e/f/g/h/i",
    ["a".repeat(50), "b".repeat(50), "c".repeat(50), "d".repeat(50)].join("/"),
    "a".repeat(65),
  ];
  for (const value of invalid) {
    assert.throws(
      () => normalizePagesDir(value),
      (error) => error.code === "INVALID_ARGUMENT"
        && error.message === "html-dir must be a relative path of safe segments",
      value,
    );
  }
});

test("P3 preview reports absent content and writes nothing", async () => {
  const repo = repository("preview");
  const result = await releasePages({ repo });
  // Windows temp paths may use 8.3 short names; the result is the canonical long path.
  const canonical = realpathSync.native(repo);
  assert.equal(result.repo, canonical);
  assert.equal(result.path, join(canonical, RELEASE_PAGES_WORKFLOW));
  assert.equal(result.htmlDir, "progress");
  assert.equal(result.status, "absent");
  assert.equal(result.written, false);
  assert.equal(result.content, renderReleasePagesWorkflow({ pagesDir: "progress" }));
  assert.equal(lstatSync(repo).isDirectory(), true);
  assert.throws(() => lstatSync(join(repo, ".github")), { code: "ENOENT" });
});

test("P4 write creates once, recognizes current, and preserves a conflict", async () => {
  const repo = repository("write");
  const target = join(repo, RELEASE_PAGES_WORKFLOW);
  const created = await releasePages({ repo, write: true });
  assert.equal(created.status, "absent");
  assert.equal(created.written, true);
  assert.equal(readFileSync(target, "utf8"), renderReleasePagesWorkflow({ pagesDir: "progress" }));
  if (process.platform !== "win32") {
    assert.equal(lstatSync(target).mode & 0o777, 0o644);
  }

  const current = await releasePages({ repo, write: true });
  assert.equal(current.status, "current");
  assert.equal(current.written, false);
  writeFileSync(target, "locally changed\n");
  const before = readFileSync(target);
  await assert.rejects(
    releasePages({ repo, write: true }),
    (error) => error.code === "CONFLICT"
      && error.message === "the workflow file already exists with different content",
  );
  assert.deepEqual(readFileSync(target), before);
});

test("P5 symlinked workflow paths are rejected without outside writes", async () => {
  const cases = ["github", "workflows", "target"];
  for (const kind of cases) {
    const repo = repository(`symlink-${kind}`);
    const outside = temporary(`outside-${kind}`);
    const sentinel = join(outside, "sentinel");
    writeFileSync(sentinel, "unchanged");
    if (kind === "github") {
      symlinkSync(outside, join(repo, ".github"), "dir");
    } else {
      mkdirSync(join(repo, ".github"));
      if (kind === "workflows") {
        symlinkSync(outside, join(repo, ".github", "workflows"), "dir");
      } else {
        mkdirSync(join(repo, ".github", "workflows"));
        symlinkSync(sentinel, join(repo, RELEASE_PAGES_WORKFLOW));
      }
    }
    await assert.rejects(releasePages({ repo, write: true }), { code: "INVALID_ARGUMENT" });
    assert.equal(readFileSync(sentinel, "utf8"), "unchanged");
    assert.equal(readFileSync(join(outside, "sentinel"), "utf8"), "unchanged");
  }
});

test("P6 repo must exist as a Git work tree root", async () => {
  const base = temporary("invalid-repo");
  const file = join(base, "file");
  writeFileSync(file, "x");
  for (const repo of [join(base, "missing"), file, base]) {
    await assert.rejects(
      releasePages({ repo }),
      (error) => error.code === "INVALID_ARGUMENT"
        && error.message === "repo must be a Git work tree root",
    );
  }
});

test("P7 CLI help and release-pages parsing do not change stdin commands", () => {
  const helpResult = cli(["--help"]);
  assert.equal(helpResult.status, 0, helpResult.stderr);
  const help = JSON.parse(helpResult.stdout);
  assert.match(help.usage, /release-pages/u);
  assert.equal(help.commands["release-pages"], "release-pages --repo ROOT [--html-dir DIR] [--write]");

  const repo = repository("cli-parse");
  for (const args of [
    ["release-pages"],
    ["release-pages", "--unknown"],
    ["release-pages", "--repo", repo, "--repo", repo],
    ["release-pages", "--repo"],
    ["release-pages", "--html-dir", "x"],
    ["release-pages", "--repo", repo, "--write", "--write"],
  ]) errorPayload(cli(args));

  const checks = cli(["checks"], { input: "[]" });
  assert.equal(checks.status, 0, checks.stderr);
  assert.equal(JSON.parse(checks.stdout).verdict, "none");
  const gate = cli(["merge-gate"], { input: "{}" });
  errorPayload(gate);
});

test("P8 registry and role card expose git.release-pages", () => {
  const notesIndex = CAPABILITIES.findIndex(({ id }) => id === "git.release-notes");
  const capability = CAPABILITIES[notesIndex + 1];
  assert.deepEqual(capability, {
    id: "git.release-pages",
    role: "git",
    summary: "生成GitHub工作流：每次Release上传已提交的plan与gantt网页；写入须用户同意",
    effect: "file",
    consent: "user",
    entry: {
      path: "src/git-cli.js",
      command: "release-pages",
      args: "--repo ROOT [--html-dir DIR] [--write]",
    },
    mcp: null,
    doc: "docs/git/release-pages.md",
  });
  const result = spawnSync(process.execPath, [rolesCli, "cap", "--id", "git.release-pages"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const card = JSON.parse(result.stdout);
  assert.equal(card.run, `node ${root}/src/git-cli.js release-pages --repo ROOT [--html-dir DIR] [--write]`);
});

test("P9 rendered bash scripts validate tags, pages, assets, and upload argv", (t) => {
  if (!bashAvailable()) {
    t.skip("bash is unavailable");
    return;
  }
  const [tagScript, uploadScript] = extractRunBlocks(
    renderReleasePagesWorkflow({ pagesDir: "progress" }),
  );
  const workspace = temporary("scripts");
  const output = join(workspace, "output");

  const validTag = runBash(tagScript, {
    cwd: workspace,
    env: { INPUT_TAG: "v1.2.3", EVENT_TAG: "", GITHUB_OUTPUT: output },
  });
  assert.equal(validTag.status, 0, validTag.stderr);
  assert.equal(readFileSync(output, "utf8"), "tag=v1.2.3\n");
  for (const tag of ["", "-x", "a..b", "a b", "$(id)"]) {
    writeFileSync(output, "");
    const result = runBash(tagScript, {
      cwd: workspace,
      env: { INPUT_TAG: tag, EVENT_TAG: "", GITHUB_OUTPUT: output },
    });
    assert.equal(result.status, 1, tag);
    assert.equal(readFileSync(output, "utf8"), "", tag);
  }

  const bin = join(workspace, "bin");
  const log = join(workspace, "gh.log");
  mkdirSync(bin);
  const gh = join(bin, "gh");
  writeFileSync(gh, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "$GH_LOG"\nif [[ "$1 $2" == "release view" ]]; then printf '%s\\n' "\${GH_ASSETS:-}"; fi\n`);
  chmodSync(gh, 0o755);
  const progress = join(workspace, "progress");
  mkdirSync(progress);
  const plan = join(progress, "plan.html");
  const gantt = join(progress, "gantt.html");
  const baseEnv = {
    PATH: `${bin}:${process.env.PATH}`,
    GH_LOG: log,
    GH_ASSETS: "",
    GH_TOKEN: "token",
    REPOSITORY: "octo/example",
    TAG: "v1.2.3",
    PAGES_DIR: "progress",
  };
  const resetPages = () => {
    writePage(plan, "<!-- pm-skill:plan-html v1 -->");
    writePage(gantt, "<!-- pm-skill:gantt-html v1 -->");
    writeFileSync(log, "");
  };

  resetPages();
  const uploaded = runBash(uploadScript, { cwd: workspace, env: baseEnv });
  assert.equal(uploaded.status, 0, uploaded.stderr);
  const uploadLines = readFileSync(log, "utf8").trimEnd().split("\n");
  assert.deepEqual(uploadLines, [
    "release view v1.2.3 --repo octo/example --json assets --jq .assets[].name",
    "release upload v1.2.3 --repo octo/example progress/plan.html progress/gantt.html",
  ]);

  resetPages();
  unlinkSync(plan);
  let failed = runBash(uploadScript, { cwd: workspace, env: baseEnv });
  assert.equal(failed.status, 1, "missing page");
  assert.equal(readFileSync(log, "utf8").includes("release upload"), false);

  resetPages();
  const outsidePage = join(workspace, "outside-page");
  writeFileSync(outsidePage, "x");
  unlinkSync(plan);
  symlinkSync(outsidePage, plan);
  failed = runBash(uploadScript, { cwd: workspace, env: baseEnv });
  assert.equal(failed.status, 1, "symlink page");
  assert.equal(readFileSync(log, "utf8").includes("release upload"), false);
  unlinkSync(plan);

  resetPages();
  writePage(plan, "<!-- wrong -->");
  failed = runBash(uploadScript, { cwd: workspace, env: baseEnv });
  assert.equal(failed.status, 1, "wrong marker");
  assert.equal(readFileSync(log, "utf8").includes("release upload"), false);

  resetPages();
  failed = runBash(uploadScript, {
    cwd: workspace,
    env: { ...baseEnv, GH_ASSETS: "plan.html" },
  });
  assert.equal(failed.status, 1, "existing asset");
  assert.equal(readFileSync(log, "utf8").includes("release upload"), false);
});

test("P10 PAGES_DIR renders as a quoted string even for YAML-ambiguous names", () => {
  for (const value of ["null", "Null", "true", "off", "yes", "123", "1e3", "0x10", "1.0", "progress"]) {
    const workflow = renderReleasePagesWorkflow({ pagesDir: value });
    const lines = workflow.split("\n").filter((line) => line.trimStart().startsWith("PAGES_DIR:"));
    assert.deepEqual(lines, [`          PAGES_DIR: '${value}'`], value);
  }
});

test("P11 documented workflow_call snippet waits for the job whose tag it reads", () => {
  const doc = readFileSync(resolve(root, "docs/git/release-pages.md"), "utf8");
  const blocks = [...doc.matchAll(/```yaml\n([\s\S]*?)```/gu)].map((match) => match[1]);
  const callers = blocks.filter((block) => block.includes("uses: ./.github/workflows/pm-release-pages.yml"));
  assert.equal(callers.length, 1);
  const references = [...callers[0].matchAll(/needs\.([A-Za-z0-9_-]+)\.outputs/gu)].map((match) => match[1]);
  assert.ok(references.length > 0);
  for (const job of references) {
    assert.match(callers[0], new RegExp(`^\\s+needs: (?:${job}|\\[[^\\]]*\\b${job}\\b[^\\]]*\\])\\s*$`, "mu"), job);
  }
});
