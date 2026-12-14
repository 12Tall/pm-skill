#!/usr/bin/env node

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  planPlatformCheck,
  requestPlatformCheck,
  resultPlatformCheck,
} from "./platform-check.js";

const USAGE = {
  usage: "node src/platform-check-cli.js plan|request|result [参数]",
  commands: {
    plan: "--project ROOT --base REF [--platforms linux,windows,macos[,android]] [--config FILE]",
    request: "--project ROOT --os ubuntu|windows|macos --tests TEXT [--branch B] [--workflow FILE] [--execute]",
    result: "--project ROOT --run ID --sha SHA --os ubuntu|windows|macos|android --tests TEXT [--capabilities FILE]",
  },
};

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  throw error;
}

function argumentsFor(command, argv) {
  const flags = command === "request" ? new Set(["--execute"]) : new Set();
  const allowed = {
    plan: new Set(["--project", "--base", "--platforms", "--config"]),
    request: new Set(["--project", "--os", "--tests", "--branch", "--workflow", "--execute"]),
    result: new Set(["--project", "--run", "--sha", "--os", "--tests", "--capabilities"]),
  }[command];
  if (!allowed) invalid(`未知命令：${command ?? ""}`);
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (!allowed.has(option)) invalid(`未知参数：${option ?? ""}`);
    if (values.has(option)) invalid(`${option}只能提供一次`);
    if (flags.has(option)) {
      values.set(option, true);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value === "" || value.startsWith("--")) invalid(`${option}需要一个值`);
    values.set(option, value);
    index += 1;
  }
  if (!values.has("--project")) invalid("--project需要一个值");
  return values;
}

export function runPlatformCheckCli(argv, dependencies = {}) {
  if (argv.length === 1 && argv[0] === "--help") return { output: USAGE };
  const command = argv[0];
  const values = argumentsFor(command, argv.slice(1));
  const project = resolve(values.get("--project"));
  if (command === "plan") {
    if (!values.has("--base")) invalid("--base需要一个值");
    return { output: planPlatformCheck({
      project,
      base: values.get("--base"),
      platforms: values.get("--platforms"),
      configFile: values.get("--config") ?? null,
    }, dependencies) };
  }
  if (command === "request") {
    for (const required of ["--os", "--tests"]) if (!values.has(required)) invalid(`${required}需要一个值`);
    return { output: requestPlatformCheck({
      project,
      os: values.get("--os"),
      tests: values.get("--tests"),
      branch: values.get("--branch"),
      workflow: values.get("--workflow") ?? "ci-matrix.yml",
      execute: values.has("--execute"),
    }, dependencies) };
  }
  for (const required of ["--run", "--sha", "--os", "--tests"]) {
    if (!values.has(required)) invalid(`${required}需要一个值`);
  }
  return { output: resultPlatformCheck({
    project,
    run: values.get("--run"),
    sha: values.get("--sha"),
    os: values.get("--os"),
    tests: values.get("--tests"),
    capabilities: values.get("--capabilities"),
  }, dependencies) };
}

function printError(error) {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    error: { code: error?.code ?? "INTERNAL_ERROR", message: error instanceof Error ? error.message : String(error) },
    ...USAGE,
  })}\n`);
}

function main() {
  // 推送前的目标报告先单独输出一行JSON，最后一行仍是结果。
  const log = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
  const { output } = runPlatformCheckCli(process.argv.slice(2), { log });
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    printError(error);
    process.exitCode = error?.code === "INVALID_ARGUMENT" ? 64 : 2;
  }
}
