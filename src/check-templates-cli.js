#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  addCheckTemplate,
  listCheckTemplates,
  removeCheckTemplate,
  showCheckTemplate,
} from "./check-templates.js";

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  throw error;
}

function helpPayload() {
  return {
    usage: "node src/check-templates-cli.js list|show|add|remove",
    commands: {
      list: "list",
      show: "show --id ID",
      add: "add --file JSON",
      remove: "remove --id ID",
    },
  };
}

function parseArguments(argv) {
  if ((argv.length === 1 && ["--help", "help"].includes(argv[0]))
    || (argv.length === 2 && ["list", "show", "add", "remove"].includes(argv[0]) && argv[1] === "--help")) {
    return { help: true };
  }
  const command = argv[0];
  if (!["list", "show", "add", "remove"].includes(command)) invalid("命令必须是list、show、add或remove");
  if (command === "list") {
    if (argv.length !== 1) invalid("list不接受参数");
    return { help: false, command };
  }
  const option = command === "add" ? "--file" : "--id";
  if (argv.length !== 3 || argv[1] !== option || argv[2] === "") {
    invalid(`${command}需要${option}`);
  }
  return { help: false, command, value: argv[2] };
}

function readJson(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    invalid("无法读取JSON文件");
  }
  try {
    return JSON.parse(text);
  } catch {
    invalid("JSON格式无效");
  }
}

export function run(argv, options = {}) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  if (parsed.command === "list") return { templates: listCheckTemplates(options) };
  if (parsed.command === "show") return showCheckTemplate(parsed.value, options);
  if (parsed.command === "add") return addCheckTemplate(readJson(parsed.value), options);
  return removeCheckTemplate(parsed.value, options);
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message = typeof error?.message === "string" && error.message !== "" ? error.message : "操作失败";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  try {
    process.stdout.write(`${JSON.stringify(run(process.argv.slice(2), { env: process.env }))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
