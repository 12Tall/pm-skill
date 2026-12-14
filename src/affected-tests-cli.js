#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { dependencyClosure, planAffectedTests } from "./affected-tests.js";
import { cacheDirectory, cacheKey, clear, lookup, recordPass } from "./test-cache.js";

const REPORTER = new URL("./test-cache-reporter.js", import.meta.url).href;
const USAGE = {
  usage: [
    "node src/affected-tests-cli.js --list [--project ROOT] [--base REF]",
    "node src/affected-tests-cli.js --run [--cache] [--project ROOT] [--base REF]",
    "node src/affected-tests-cli.js --clear-cache [--project ROOT]",
  ],
  options: {
    "--project": "项目根目录（默认当前目录）",
    "--base": "并入 REF...HEAD 的已提交改动",
    "--list": "只列出按改动挑选的测试（默认）",
    "--run": "列出后用node --test运行挑选的测试",
    "--cache": "与--run同用，复用依赖闭包未变的已通过结果",
    "--clear-cache": "清空本项目在本机的测试结果缓存",
    "--help": "显示此 JSON 用法",
  },
  examples: [
    "--list [--project ROOT] [--base REF]",
    "--run [--cache] [--project ROOT] [--base REF]",
    "--clear-cache [--project ROOT]",
  ],
};

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  throw error;
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (!["--project", "--base", "--list", "--run", "--cache", "--clear-cache"].includes(option)) {
      invalid(`未知参数：${option ?? ""}`);
    }
    if (values.has(option)) invalid(`${option} 只能提供一次`);
    if (["--list", "--run", "--cache", "--clear-cache"].includes(option)) {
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
  if (values.has("--clear-cache")) {
    if (["--base", "--list", "--run", "--cache"].some((option) => values.has(option))) {
      invalid("--clear-cache 只能与--project同用");
    }
    return {
      help: false,
      mode: "clear-cache",
      root: resolve(values.get("--project") ?? process.cwd()),
    };
  }
  if (values.has("--list") && values.has("--run")) invalid("--list 与 --run 不能同时使用");
  if (values.has("--cache") && !values.has("--run")) invalid("--cache 只能与--run同用");
  return {
    help: false,
    base: values.get("--base") ?? null,
    cache: values.has("--cache"),
    mode: values.has("--run") ? "run" : "list",
    root: resolve(values.get("--project") ?? process.cwd()),
  };
}

function printError(error) {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    ...USAGE,
  })}\n`);
}

function canonical(path) {
  try {
    // native版本在Windows上也展开8.3短文件名。
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

// reporter给出测试进程看到的路径（经cwd解析，通常是真实路径）；按真实路径对照，项目路径含符号链接时也能对上。
function reporterResults(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed.files)) return new Map();
    return new Map(Object.entries(parsed.files ?? {}).map(([file, status]) => [canonical(file), status]));
  } catch {
    return new Map();
  }
}

function runTests(root, tests, reportPath = null) {
  const args = reportPath === null
    ? ["--test", ...tests]
    : [
      "--test",
      "--test-reporter=tap",
      "--test-reporter-destination=stdout",
      `--test-reporter=${REPORTER}`,
      `--test-reporter-destination=${reportPath}`,
      ...tests,
    ];
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    env: process.env,
    shell: false,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw new Error(`无法运行测试：${result.error.message}`);
  return result.status ?? 1;
}

function runCached(plan, root) {
  const directory = cacheDirectory(root, { env: process.env });
  const closures = dependencyClosure({ root, tests: plan.tests });
  const keys = new Map();
  const pending = [];
  const cached = [];
  for (const test of plan.tests) {
    const key = cacheKey({ root, test, files: closures.get(test) ?? [test] });
    keys.set(test, key);
    if (lookup(directory, key) === null) pending.push(test);
    else cached.push(test);
  }
  const output = {
    ...plan,
    cached,
    reasons: Object.fromEntries(Object.entries(plan.reasons).map(([test, reasons]) => [
      test,
      cached.includes(test) ? [...reasons, "缓存复用：闭包未变"].sort() : reasons,
    ])),
  };
  process.stdout.write(`${JSON.stringify(output)}\n`);
  if (pending.length === 0) return 0;

  const temporary = mkdtempSync(join(tmpdir(), "pm-test-cache-report-"));
  const reportPath = join(temporary, "results.json");
  try {
    const status = runTests(root, pending, reportPath);
    const files = reporterResults(reportPath);
    for (const test of pending) {
      const absolute = canonical(resolve(root, ...test.split("/")));
      if (files.get(absolute) === "pass") recordPass(directory, keys.get(test), test);
    }
    return status;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${JSON.stringify(USAGE)}\n`);
    return 0;
  }
  if (options.mode === "clear-cache") {
    const directory = cacheDirectory(options.root, { env: process.env });
    process.stdout.write(`${JSON.stringify({ cleared: clear(directory) })}\n`);
    return 0;
  }
  const plan = planAffectedTests({ root: options.root, base: options.base });
  if (options.mode === "list") {
    process.stdout.write(`${JSON.stringify(plan)}\n`);
    return 0;
  }
  if (options.cache) return runCached(plan, options.root);
  process.stderr.write(`${JSON.stringify(plan)}\n`);
  if (plan.tests.length === 0) return 0;
  return runTests(options.root, plan.tests);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    printError(error);
    process.exitCode = error?.code === "INVALID_ARGUMENT" ? 2 : 2;
  }
}
