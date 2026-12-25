#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { planAffectedTests as planWithEngine } from "../src/affected-tests.js";
import { JOURNEY_FILES } from "./test-full.js";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_PATTERN = /^test\/.+\.test\.js$/u;
const GRAPH_PATTERN = /^(?:src|scripts|hosts|test)\/.+\.js$/u;
const NO_TEST_PATTERNS = [
  /^PROGRESS\.md$/u,
  /^progress\//u,
  /^\.gitignore$/u,
  /^LICENSE$/u,
];
const USAGE = {
  usage: "node scripts/test-affected.js [--base REF] [--list|--run] [--root DIR]",
  options: {
    "--base": "并入 REF...HEAD 的已提交改动",
    "--list": "只列出按改动挑选的测试（默认）",
    "--run": "列出后运行挑选的测试",
    "--root": "仓库根目录",
    "--help": "显示此 JSON 用法",
  },
};

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  throw error;
}

function normalizePath(value) {
  const normalized = posix.normalize(value.replaceAll("\\", "/"));
  return normalized.startsWith("./") ? normalized.slice(2) : normalized;
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (!["--base", "--list", "--run", "--root"].includes(option)) {
      invalid(`未知参数：${option ?? ""}`);
    }
    if (values.has(option)) invalid(`${option} 只能提供一次`);
    if (option === "--list" || option === "--run") {
      values.set(option, true);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value === "" || value.startsWith("--")) {
      invalid(`${option} 需要一个值`);
    }
    values.set(option, value);
    index += 1;
  }
  if (values.has("--list") && values.has("--run")) invalid("--list 与 --run 不能同时使用");
  return {
    help: false,
    base: values.get("--base") ?? null,
    mode: values.has("--run") ? "run" : "list",
    root: resolve(values.get("--root") ?? DEFAULT_ROOT),
  };
}

function npmTestFiles(root) {
  const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const command = packageJson.scripts?.test;
  if (typeof command !== "string") throw new Error("package.json 缺少 scripts.test");
  return command.split(/\s+/u).filter((argument) => TEST_PATTERN.test(normalizePath(argument)));
}

function ruleTests(path, status) {
  const rows = [];
  const structuralJs = /^(?:src|scripts|hosts)\/.+\.js$/u.test(path)
    && ["A", "D", "R"].includes(status);
  if (structuralJs) rows.push(
    "test/capabilities-acceptance.test.js",
    "test/capabilities.test.js",
  );
  if (path.endsWith(".md")) rows.push("test/docs-prose.test.js", "test/doc-links.test.js");
  if (path === "SKILL.md" || path.startsWith("roles/")) rows.push("test/skill-router.test.js");
  if (["src/mandatory-rules.js", "AGENTS.md", "SKILL.md"].includes(path)) rows.push(
    "test/mandatory-rules.test.js",
    "test/mandatory-rules-acceptance.test.js",
  );
  if (
    [
      "SKILL.md",
      "src/bootstrap-block.js",
      "src/mandatory-rules.js",
      "src/capabilities.js",
      "src/mcp-server.js",
      "test/fixtures/token-budget-baseline.json",
    ].includes(path) || /^roles\/[^/]+\.md$/u.test(path)
  ) rows.push("test/token-budget.test.js");
  if (path === "package.json") rows.push(
    "test/test-entrypoints.test.js",
    "test/test-entrypoints-acceptance.test.js",
  );
  if (path.startsWith(".github/workflows/")) rows.push(
    "test/release-workflow.test.js",
    "test/ci-triage-acceptance.test.js",
  );
  if (path === "scripts/test-portability.js") rows.push("test/test-portability.test.js");
  if (path === "scripts/setup.js") rows.push("test/setup.test.js");
  if (["src/host-inject.js", "src/host-inject-cli.js"].includes(path)) {
    rows.push("test/host-inject.test.js");
  }
  if (path === "src/pmp-submit.js") rows.push("test/pmp-dedupe.test.js");
  if (path === "scripts/test-affected.js") rows.push("test/test-affected.test.js");
  return [...new Set(rows)];
}

export function planAffectedTests({ root = DEFAULT_ROOT, base = null } = {}) {
  const absoluteRoot = resolve(root);
  if (!existsSync(absoluteRoot) || !statSync(absoluteRoot).isDirectory()) {
    throw new Error("--root 必须是已存在的目录");
  }
  return planWithEngine({
    root: absoluteRoot,
    base,
    testPattern: TEST_PATTERN,
    graphPattern: GRAPH_PATTERN,
    noTestPatterns: NO_TEST_PATTERNS,
    ruleTests,
    alwaysRun: [{ path: "test/test-portability.test.js", reason: "任何改动均必跑可移植性检查" }],
    skipUnlessChanged: JOURNEY_FILES,
    fallbackTests: npmTestFiles,
  });
}

function printError(error) {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    ...USAGE,
  })}\n`);
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${JSON.stringify(USAGE)}\n`);
    return 0;
  }
  const plan = planAffectedTests({ root: options.root, base: options.base });
  if (options.mode === "list") {
    process.stdout.write(`${JSON.stringify(plan)}\n`);
    return 0;
  }
  process.stderr.write(`${JSON.stringify(plan)}\n`);
  if (plan.tests.length === 0) return 0;
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", ...plan.tests], {
    cwd: options.root,
    env: process.env,
    shell: false,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw new Error(`无法运行测试：${result.error.message}`);
  return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    printError(error);
    process.exitCode = error?.code === "INVALID_ARGUMENT" ? 2 : 2;
  }
}
