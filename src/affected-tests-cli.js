#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { planAffectedTests } from "./affected-tests.js";

const USAGE = {
  usage: "node src/affected-tests-cli.js [--project ROOT] [--base REF] [--list|--run]",
  options: {
    "--project": "项目根目录（默认当前目录）",
    "--base": "并入 REF...HEAD 的已提交改动",
    "--list": "只列出按改动挑选的测试（默认）",
    "--run": "列出后用node --test运行挑选的测试",
    "--help": "显示此 JSON 用法",
  },
  examples: [
    "--list [--project ROOT] [--base REF]",
    "--run [--project ROOT] [--base REF]",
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
    if (!["--project", "--base", "--list", "--run"].includes(option)) {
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
  const result = spawnSync(process.execPath, ["--test", ...plan.tests], {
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
