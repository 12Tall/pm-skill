#!/usr/bin/env node

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  analyzePlatformRisk,
  parsePlatforms,
  readPlatformRiskConfig,
} from "./platform-risk.js";

const USAGE = {
  usage: "node src/platform-risk-cli.js --project ROOT --base REF [--platforms linux,windows,macos[,android]] [--config FILE]",
  options: {
    "--project": "Git项目根目录",
    "--base": "明确的比较基线；改动范围为REF...HEAD及工作区",
    "--platforms": "声明支持的平台，默认linux,windows,macos",
    "--config": "项目专用选测与编排JSON配置",
    "--help": "显示此JSON用法",
  },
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
    if (!["--project", "--base", "--platforms", "--config"].includes(option)) {
      invalid(`未知参数：${option ?? ""}`);
    }
    if (values.has(option)) invalid(`${option}只能提供一次`);
    const value = argv[index + 1];
    if (value === undefined || value === "" || value.startsWith("--")) invalid(`${option}需要一个值`);
    values.set(option, value);
    index += 1;
  }
  if (!values.has("--project")) invalid("--project需要一个值");
  if (!values.has("--base")) invalid("需要明确的比较基线");
  return {
    help: false,
    project: resolve(values.get("--project")),
    base: values.get("--base"),
    platforms: parsePlatforms(values.get("--platforms")),
    configFile: values.get("--config") ?? null,
  };
}

function printError(error) {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    error: {
      code: error?.code ?? "INTERNAL_ERROR",
      message: error instanceof Error ? error.message : String(error),
    },
    ...USAGE,
  })}\n`);
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${JSON.stringify(USAGE)}\n`);
    return 0;
  }
  const config = readPlatformRiskConfig(options.configFile);
  const output = analyzePlatformRisk({ ...options, config });
  process.stdout.write(`${JSON.stringify(output)}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    printError(error);
    process.exitCode = error?.code === "INVALID_ARGUMENT" ? 2 : 2;
  }
}
