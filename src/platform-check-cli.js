#!/usr/bin/env node

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  attributePlatformFailure,
  closePlatformFailure,
  planPlatformCheck,
  requestPlatformCheck,
  resultPlatformCheck,
} from "./platform-check.js";
import { prepareSqliteCli } from "./sqlite-cli.js";

const USAGE = {
  usage: "node src/platform-check-cli.js plan|request|result|attribute|close [参数]",
  commands: {
    plan: "--project ROOT --base REF [--platforms linux,windows,macos[,android]] [--config FILE]",
    request: "--project ROOT --os ubuntu|windows|macos --tests TEXT [--branch B] [--workflow FILE] [--execute]",
    result: "--project ROOT --run ID --sha SHA --os ubuntu|windows|macos|android --tests TEXT [--capabilities FILE]",
    attribute: "--project ROOT --id R --node N --test T --assertion A --classification C --decision D --platform P --failure-sha SHA [--run-url URL] [--constraint ID]... --expected-revision N --actor NAME",
    close: "--project ROOT --id R --fix-sha SHA --fix-run ID [--regression-run ID --regression-os OS | --regression-local] [--capabilities FILE] [--baseline-file PATH]... --expected-revision N --actor NAME",
  },
};

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  throw error;
}

function argumentsFor(command, argv) {
  const flags = new Set(command === "request" ? ["--execute"] : command === "close" ? ["--regression-local"] : []);
  const repeatable = new Set(command === "attribute" ? ["--constraint"] : command === "close" ? ["--baseline-file"] : []);
  const allowed = {
    plan: new Set(["--project", "--base", "--platforms", "--config"]),
    request: new Set(["--project", "--os", "--tests", "--branch", "--workflow", "--execute"]),
    result: new Set(["--project", "--run", "--sha", "--os", "--tests", "--capabilities"]),
    attribute: new Set(["--project", "--id", "--node", "--test", "--assertion", "--classification", "--decision", "--platform", "--failure-sha", "--run-url", "--constraint", "--expected-revision", "--actor"]),
    close: new Set(["--project", "--id", "--fix-sha", "--fix-run", "--regression-run", "--regression-os", "--regression-local", "--capabilities", "--baseline-file", "--expected-revision", "--actor"]),
  }[command];
  if (!allowed) invalid(`未知命令：${command ?? ""}`);
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (!allowed.has(option)) invalid(`未知参数：${option ?? ""}`);
    if (values.has(option) && !repeatable.has(option)) invalid(`${option}只能提供一次`);
    if (flags.has(option)) {
      values.set(option, true);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value === "" || value.startsWith("--")) invalid(`${option}需要一个值`);
    if (repeatable.has(option)) values.set(option, [...(values.get(option) ?? []), value]);
    else values.set(option, value);
    index += 1;
  }
  if (!values.has("--project")) invalid("--project需要一个值");
  return values;
}

async function withStore(project, callback) {
  prepareSqliteCli();
  const { ProjectStore } = await import("./project-store.js");
  const store = new ProjectStore(project);
  try {
    return callback(store);
  } finally {
    store.close();
  }
}

export async function runPlatformCheckCli(argv, dependencies = {}) {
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
  if (command === "result") {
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
  if (command === "attribute") {
    for (const required of ["--id", "--node", "--test", "--assertion", "--classification", "--decision", "--platform", "--failure-sha", "--expected-revision", "--actor"]) {
      if (!values.has(required)) invalid(`${required}需要一个值`);
    }
    return { output: await withStore(project, (store) => attributePlatformFailure(store, {
      project,
      id: values.get("--id"),
      node: values.get("--node"),
      test: values.get("--test"),
      assertion: values.get("--assertion"),
      classification: values.get("--classification"),
      decision: values.get("--decision"),
      platform: values.get("--platform"),
      failureSha: values.get("--failure-sha"),
      runUrl: values.get("--run-url"),
      constraintIds: values.get("--constraint") ?? [],
      expectedRevision: values.get("--expected-revision"),
      actor: values.get("--actor"),
    })) };
  }
  for (const required of ["--id", "--fix-sha", "--fix-run", "--expected-revision", "--actor"]) {
    if (!values.has(required)) invalid(`${required}需要一个值`);
  }
  const remoteRegression = values.has("--regression-run") || values.has("--regression-os");
  if (remoteRegression && !(values.has("--regression-run") && values.has("--regression-os"))) {
    invalid("--regression-run与--regression-os须同时提供");
  }
  if (values.has("--regression-local") && remoteRegression) invalid("回归运行与本机回归只能选择一种");
  return { output: await withStore(project, (store) => closePlatformFailure(store, {
    project,
    id: values.get("--id"),
    fixSha: values.get("--fix-sha"),
    fixRun: values.get("--fix-run"),
    regressionRun: values.get("--regression-run"),
    regressionOs: values.get("--regression-os"),
    regressionLocal: values.has("--regression-local"),
    capabilities: values.get("--capabilities"),
    baselineFiles: values.get("--baseline-file") ?? [],
    expectedRevision: values.get("--expected-revision"),
    actor: values.get("--actor"),
  }, dependencies)) };
}

function printError(error) {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    error: { code: error?.code ?? "INTERNAL_ERROR", message: error instanceof Error ? error.message : String(error) },
    ...USAGE,
  })}\n`);
}

async function main() {
  // 推送前的目标报告先单独输出一行JSON，最后一行仍是结果。
  const log = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
  const { output } = await runPlatformCheckCli(process.argv.slice(2), { log });
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    printError(error);
    process.exitCode = error?.code === "INVALID_ARGUMENT" ? 64 : 2;
  }
}
