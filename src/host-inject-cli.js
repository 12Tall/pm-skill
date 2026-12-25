#!/usr/bin/env node

import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

import { ejectHosts, hostStatus, injectHosts, HOST_NAMES } from "./host-inject.js";
import { isMainModule } from "./is-main.js";

const SCRIPT = fileURLToPath(import.meta.url);

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function help() {
  return {
    usage: "node src/host-inject-cli.js <inject|status|eject> --skill DIR [options]",
    commands: {
      inject: `inject --home DIR --skill DIR [--only ${HOST_NAMES.join("|")}] [--migrate] [--dry-run]`,
      status: `status --home DIR --skill DIR [--only ${HOST_NAMES.join("|")}]`,
      eject: `eject --home DIR --skill DIR [--only ${HOST_NAMES.join("|")}] [--dry-run]`,
    },
  };
}

function parse(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  const command = argv.shift();
  if (!["inject", "status", "eject"].includes(command)) throw invalid("命令必须是 inject、status 或 eject");
  const options = { home: homedir(), migrate: false, dryRun: false };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!["--home", "--skill", "--only", "--migrate", "--dry-run"].includes(token)) throw invalid(`未知参数：${token}`);
    if (seen.has(token)) throw invalid(`参数重复：${token}`);
    seen.add(token);
    if (token === "--migrate" || token === "--dry-run") {
      options[token === "--migrate" ? "migrate" : "dryRun"] = true;
      continue;
    }
    const value = argv[++index];
    if (!value || value.startsWith("--")) throw invalid(`${token} 缺少值`);
    options[token.slice(2)] = value;
  }
  if (!options.skill) throw invalid("必须提供 --skill DIR");
  if (command !== "inject" && options.migrate) throw invalid("--migrate 仅用于 inject");
  if (command === "status" && options.dryRun) throw invalid("status 本身只读，不接受 --dry-run");
  return { help: false, command, options };
}

async function main() {
  try {
    const parsed = parse(process.argv.slice(2));
    if (parsed.help) {
      process.stdout.write(`${JSON.stringify(help())}\n`);
      return;
    }
    const operation = parsed.command === "inject" ? injectHosts : parsed.command === "status" ? hostStatus : ejectHosts;
    const hosts = await operation(parsed.options);
    process.stdout.write(`${JSON.stringify({ command: parsed.command, hosts, dryRun: parsed.options.dryRun })}\n`);
    // 个别宿主未完成时用 2；1 只表示整个注入器出错。
    if (hosts.some(({ status }) => status === "conflict" || status === "failed")) process.exitCode = 2;
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ error: { code: error?.code ?? "INTERNAL_ERROR", message: error?.message ?? String(error) } })}\n`);
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) await main();
