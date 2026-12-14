#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { checkClarification } from "./clarify.js";

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  throw error;
}

function helpPayload() {
  return {
    usage: "node src/clarify-cli.js check --file JSON|-",
    commands: { check: "check --file JSON|-" },
  };
}

function parseArguments(argv) {
  if ((argv.length === 1 && ["--help", "help"].includes(argv[0]))
    || (argv.length === 2 && argv[0] === "check" && argv[1] === "--help")) {
    return { help: true };
  }
  if (argv[0] !== "check") invalid("命令必须是check");
  if (argv.length !== 3 || argv[1] !== "--file" || argv[2] === "") {
    invalid("用法：check --file JSON|-");
  }
  return { help: false, file: argv[2] };
}

function readJson(file) {
  let text;
  try {
    text = file === "-" ? readFileSync(0, "utf8") : readFileSync(file, "utf8");
  } catch {
    invalid("无法读取JSON文件");
  }
  try {
    return JSON.parse(text);
  } catch {
    invalid("JSON格式无效");
  }
}

export function run(argv) {
  const options = parseArguments(argv);
  if (options.help) return helpPayload();
  const result = checkClarification(readJson(options.file));
  if (!result.ok) {
    const error = new Error("澄清内容校验失败");
    error.code = "INVALID_ARGUMENT";
    error.payload = result;
    throw error;
  }
  return result;
}

function printFailure(error) {
  if (error?.payload?.ok === false && Array.isArray(error.payload.errors)) {
    process.stderr.write(`${JSON.stringify(error.payload)}\n`);
    return;
  }
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message = typeof error?.message === "string" && error.message !== ""
    ? error.message
    : "操作失败";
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
