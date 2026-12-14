#!/usr/bin/env node

import { fileURLToPath } from "node:url";

import { suggestPlanTier } from "./plan-tier.js";

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  throw error;
}

function helpPayload() {
  return {
    usage: "node src/plan-tier-cli.js suggest --project ROOT [--base REF]",
    commands: { suggest: "suggest --project ROOT [--base REF]" },
  };
}

function parseArguments(argv) {
  if ((argv.length === 1 && ["--help", "help"].includes(argv[0]))
    || (argv.length === 2 && argv[0] === "suggest" && argv[1] === "--help")) {
    return { help: true };
  }
  if (argv[0] !== "suggest") invalid("命令必须是suggest");
  const options = {};
  for (let index = 1; index < argv.length; index += 1) {
    const name = argv[index];
    if (!["--project", "--base"].includes(name)) invalid(`未知参数：${name ?? ""}`);
    if (Object.hasOwn(options, name)) invalid(`${name}只能提供一次`);
    const value = argv[index + 1];
    if (value === undefined || value === "" || value.startsWith("--")) invalid(`${name}需要一个值`);
    options[name] = value;
    index += 1;
  }
  if (!Object.hasOwn(options, "--project")) invalid("缺少--project");
  return { help: false, project: options["--project"], base: options["--base"] ?? null };
}

export function run(argv) {
  const options = parseArguments(argv);
  return options.help ? helpPayload() : suggestPlanTier(options);
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message = typeof error?.message === "string" && error.message !== "" ? error.message : "操作失败";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  try {
    process.stdout.write(`${JSON.stringify(run(process.argv.slice(2)))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
