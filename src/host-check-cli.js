import { spawnSync } from "node:child_process";
import { access, lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { inspectBootstrapBlock } from "./bootstrap-block.js";
import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import { isMainModule } from "./is-main.js";

const HOSTS = new Set(["claude-code", "pi", "antigravity"]);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SKILL_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DOC = "docs/compaction-limit.md";

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function helpPayload() {
  return {
    usage: "node src/host-check-cli.js check --project ROOT --host claude-code|pi|antigravity",
    commands: {
      check: "check --project ROOT --host claude-code|pi|antigravity",
    },
  };
}

function parseArguments(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) {
    return { help: true };
  }
  if (argv.length === 0) throw invalid("a command is required");
  if (argv[0] !== "check") throw invalid(unknownCommandMessage(["check"]));

  const options = {};
  const allowed = new Set(["project", "host"]);
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!allowed.has(name)) throw invalid(unknownOptionMessage(allowed));
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    options[name] = value;
    index += 1;
  }
  const missing = [...allowed].filter((name) => !Object.hasOwn(options, name));
  if (missing.length > 0) throw invalid(missingOptionMessage(missing));
  if (!HOSTS.has(options.host)) {
    throw invalid("host must be claude-code, pi, or antigravity");
  }
  return { command: "check", options };
}

async function projectDirectory(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw invalid("project must be an existing directory");
  }
  try {
    const project = await realpath(resolve(value));
    if (!(await stat(project)).isDirectory()) throw new Error("not a directory");
    return project;
  } catch {
    throw invalid("project must be an existing directory");
  }
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function command(parts) {
  return parts.map(shellQuote).join(" ");
}

function fix(anchor, fixCommand) {
  return {
    doc: `${DOC}#${anchor}`,
    command: fixCommand,
    consent: "user",
  };
}

function item(id, status, file, detail, itemFix = null) {
  return { id, status, file, detail, fix: status === "ok" ? null : itemFix };
}

async function pathExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function regularFileExists(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function readJson(path) {
  try {
    const bytes = await readFile(path);
    try {
      return { state: "ok", value: JSON.parse(bytes.toString("utf8")) };
    } catch {
      return { state: "malformed" };
    }
  } catch (error) {
    if (error?.code === "ENOENT") return { state: "absent" };
    return { state: "unreadable" };
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseShellArgv(text) {
  if (typeof text !== "string") return null;
  const argv = [];
  let current = "";
  let state = "plain";
  let started = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (state === "single") {
      if (character === "'") state = "plain";
      else current += character;
      continue;
    }
    if (state === "double") {
      if (character === '"') {
        state = "plain";
      } else if (character === "\\") {
        if (index + 1 >= text.length) return null;
        const next = text[index + 1];
        if (next === "$" || next === "`" || next === '"' || next === "\\" || next === "\n") {
          index += 1;
          if (next !== "\n") current += next;
        } else {
          current += character;
        }
      } else {
        current += character;
      }
      continue;
    }
    if (/\s/u.test(character)) {
      if (started) {
        argv.push(current);
        current = "";
        started = false;
      }
    } else if (character === "'") {
      state = "single";
      started = true;
    } else if (character === '"') {
      state = "double";
      started = true;
    } else if (character === "\\") {
      index += 1;
      if (index >= text.length) return null;
      current += text[index];
      started = true;
    } else {
      current += character;
      started = true;
    }
  }
  if (state !== "plain") return null;
  if (started) argv.push(current);
  return argv;
}

async function matchingGuardCommand(text, host, project) {
  const argv = parseShellArgv(text);
  if (argv === null || argv.length < 5) return false;
  const tail = argv.slice(-4);
  const [script, hook, projectOption, configuredProject] = tail;
  const suffix = `hosts/${host}/compaction-guard.js`;
  if (
    hook !== "hook" ||
    projectOption !== "--project" ||
    configuredProject !== project ||
    !script.replaceAll("\\", "/").endsWith(suffix)
  ) {
    return false;
  }
  const node = argv[argv.length - 5];
  return (await pathExists(node)) && (await pathExists(script));
}

function generatedHooks(host, project) {
  const guard = join(SKILL_ROOT, "hosts", host, "compaction-guard.js");
  const result = spawnSync(process.execPath, [guard, "hooks", "--project", project], {
    encoding: "utf8",
    shell: false,
    env: process.env,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.status !== 0) {
    const reason = String(result.stderr ?? "").trim().slice(0, 300);
    throw new Error(`cannot generate ${host} hook expectation${reason ? `: ${reason}` : ""}`);
  }
  return JSON.parse(result.stdout);
}

function claudeFix(project) {
  return fix(
    "启用claude-code",
    command([
      process.execPath,
      join(SKILL_ROOT, "hosts/claude-code/compaction-guard.js"),
      "hooks",
      "--project",
      project,
    ]),
  );
}

async function claudeItems(project, expectation) {
  const regularPath = join(project, ".claude/settings.json");
  const localPath = join(project, ".claude/settings.local.json");
  const [regular, local] = await Promise.all([readJson(regularPath), readJson(localPath)]);
  const generatedEvents = Object.entries(expectation.hooks);
  const expectedTrigger = expectation.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
  const install = claudeFix(project);

  let triggerSource = null;
  let triggerValue;
  if (local.state === "malformed" || local.state === "unreadable") {
    triggerSource = { unknown: true, path: localPath };
  } else if (isObject(local.value?.env) && Object.hasOwn(local.value.env, "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE")) {
    triggerSource = { path: localPath };
    triggerValue = local.value.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
  } else if (regular.state === "malformed" || regular.state === "unreadable") {
    triggerSource = { unknown: true, path: regularPath };
  } else if (isObject(regular.value?.env) && Object.hasOwn(regular.value.env, "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE")) {
    triggerSource = { path: regularPath };
    triggerValue = regular.value.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
  }

  let trigger;
  if (triggerSource?.unknown) {
    trigger = item("trigger70", "unknown", triggerSource.path, `JSON cannot be read from ${triggerSource.path}`, install);
  } else if (triggerValue === expectedTrigger) {
    trigger = item("trigger70", "ok", triggerSource.path, `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE is ${expectedTrigger}`);
  } else if (triggerSource === null) {
    trigger = item("trigger70", "missing", localPath, "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE is not configured", install);
  } else {
    trigger = item("trigger70", "different", triggerSource.path, "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE is not 70", install);
  }

  const malformed = [
    [regularPath, regular],
    [localPath, local],
  ].find(([, loaded]) => loaded.state === "malformed" || loaded.state === "unreadable");
  const hookItems = [];
  for (const [event, expectedGroups] of generatedEvents) {
    const id = `hook.${event}`;
    if (malformed) {
      hookItems.push(item(id, "unknown", malformed[0], `JSON cannot be read from ${malformed[0]}`, install));
      continue;
    }
    const groups = [regular.value?.hooks?.[event], local.value?.hooks?.[event]]
      .filter(Array.isArray)
      .flat();
    let matched = false;
    let metadataDifferent = false;
    for (const expectedGroup of expectedGroups) {
      const expectedMatcher = expectedGroup.matcher;
      const expectedFailure = expectedGroup.hooks?.[0]?.onFailure;
      for (const group of groups) {
        for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
          if (!await matchingGuardCommand(hook?.command, "claude-code", project)) continue;
          if (group.matcher !== expectedMatcher || hook.onFailure !== expectedFailure) {
            metadataDifferent = true;
          } else {
            matched = true;
          }
        }
      }
    }
    const file = local.state === "ok" ? localPath : regularPath;
    hookItems.push(matched
      ? item(id, "ok", file, `${event} compaction guard is installed`)
      : metadataDifferent
        ? item(id, "different", file, `${event} matcher or onFailure differs`, install)
        : item(id, "missing", file, `${event} compaction guard is missing`, install));
  }
  return [trigger, ...hookItems];
}

function antigravityHookFix(project) {
  return fix(
    "启用antigravity-cli",
    command([
      process.execPath,
      join(SKILL_ROOT, "hosts/antigravity/compaction-guard.js"),
      "hooks",
      "--project",
      project,
    ]),
  );
}

async function antigravityItems(project, environment, expectation) {
  const hooksPath = join(project, ".agents/hooks.json");
  const loaded = await readJson(hooksPath);
  const hookName = Object.keys(expectation)[0];
  const install = antigravityHookFix(project);
  // 按守卫生成的每个事件（PreInvocation 计数与注入、SessionStart 注入）逐项核对。
  const hookItems = [];
  for (const event of Object.keys(expectation[hookName])) {
    const id = `hook.${event}`;
    if (loaded.state === "malformed" || loaded.state === "unreadable") {
      hookItems.push(item(id, "unknown", hooksPath, `JSON cannot be read from ${hooksPath}`, install));
      continue;
    }
    const key = loaded.value?.[hookName];
    if (key === undefined) {
      hookItems.push(item(id, "missing", hooksPath, `${hookName} is missing`, install));
      continue;
    }
    const hooks = Array.isArray(key?.[event]) ? key[event] : [];
    if (hooks.length === 0) {
      hookItems.push(item(id, "missing", hooksPath, `${hookName}.${event} is missing`, install));
      continue;
    }
    let matched = false;
    for (const hook of hooks) {
      if (await matchingGuardCommand(hook?.command, "antigravity", project)) matched = true;
    }
    hookItems.push(matched
      ? item(id, "ok", hooksPath, `${event} compaction guard is installed`)
      : item(id, "different", hooksPath, `${hookName}.${event} does not use the expected guard`, install));
  }

  const triggerFix = fix("启用antigravity-cli", "AGY_CLI_AUTO_COMPACT_OVERRIDE=70% agy");
  const value = environment.AGY_CLI_AUTO_COMPACT_OVERRIDE;
  const trigger = value === "70%"
    ? item("trigger70", "ok", "environment:AGY_CLI_AUTO_COMPACT_OVERRIDE", "AGY_CLI_AUTO_COMPACT_OVERRIDE is 70%")
    : value === undefined
      ? item("trigger70", "unknown", "environment:AGY_CLI_AUTO_COMPACT_OVERRIDE", "launch environment is not persisted in project files", triggerFix)
      : item("trigger70", "different", "environment:AGY_CLI_AUTO_COMPACT_OVERRIDE", "AGY_CLI_AUTO_COMPACT_OVERRIDE is not 70%", triggerFix);
  return [...hookItems, trigger];
}

function piSetupFix(project) {
  const setup = join(SKILL_ROOT, "hosts/pi/project-setup.js");
  return fix(
    "启用pi",
    `preview: ${command([process.execPath, setup, "--project", project])}; after consent: ${command([process.execPath, setup, "--project", project, "--write"])}`,
  );
}

function piExtensionFix(project) {
  return piSetupFix(project);
}

function piTriggerFix(project) {
  return piSetupFix(project);
}

// pi 也会自动加载项目的 .pi/extensions/ 目录；本仓库用该目录里的重新导出文件启用守卫
// （docs/compaction-limit.md“启用pi”）。返回其中引用守卫的模块路径。
const MAX_EXTENSION_BYTES = 1024 * 1024;

// 按 JavaScript 字符串规则解码一个转义；index 指向反斜杠之后的字符。
function decodeEscape(text, index) {
  const character = text[index];
  const simple = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v" };
  if (character === undefined) return { value: "", next: index };
  if (Object.hasOwn(simple, character)) return { value: simple[character], next: index + 1 };
  if (character === "0" && !/[0-9]/u.test(text[index + 1] ?? "")) return { value: "\0", next: index + 1 };
  if (character === "x") {
    const hex = text.slice(index + 1, index + 3);
    if (/^[0-9A-Fa-f]{2}$/u.test(hex)) return { value: String.fromCodePoint(Number.parseInt(hex, 16)), next: index + 3 };
  }
  if (character === "u") {
    if (text[index + 1] === "{") {
      const close = text.indexOf("}", index + 2);
      const hex = close < 0 ? "" : text.slice(index + 2, close);
      if (/^[0-9A-Fa-f]+$/u.test(hex) && Number.parseInt(hex, 16) <= 0x10ffff) {
        return { value: String.fromCodePoint(Number.parseInt(hex, 16)), next: close + 1 };
      }
    } else {
      const hex = text.slice(index + 1, index + 5);
      if (/^[0-9A-Fa-f]{4}$/u.test(hex)) return { value: String.fromCharCode(Number.parseInt(hex, 16)), next: index + 5 };
    }
  }
  if (character === "\r") return { value: "", next: text[index + 1] === "\n" ? index + 2 : index + 1 };
  if (character === "\n" || character === " " || character === " ") return { value: "", next: index + 1 };
  return { value: character, next: index + 1 };
}

// 词法扫描：区分代码、行注释、块注释与字符串，只收集紧跟 from / import / import( 的字符串字面量（已解码）。
// 不识别正则字面量；扩展文件只是很短的重新导出模块。
function moduleSpecifiers(text) {
  const specifiers = [];
  let code = "";
  let index = 0;
  while (index < text.length) {
    const character = text[index];
    const next = text[index + 1];
    if (character === "/" && next === "/") {
      let end = index + 2;
      while (end < text.length && !"\n\r\u2028\u2029".includes(text[end])) end += 1;
      index = end;
      continue;
    }
    if (character === "/" && next === "*") {
      const end = text.indexOf("*/", index + 2);
      index = end < 0 ? text.length : end + 2;
      code += " ";
      continue;
    }
    if (character === "\"" || character === "'" || character === "`") {
      let value = "";
      let cursor = index + 1;
      let closed = false;
      while (cursor < text.length) {
        const current = text[cursor];
        if (current === "\\") {
          const decoded = decodeEscape(text, cursor + 1);
          value += decoded.value;
          cursor = decoded.next;
          continue;
        }
        if (current === character) {
          closed = true;
          cursor += 1;
          break;
        }
        if (character !== "`" && current === "\n") break;
        value += current;
        cursor += 1;
      }
      if (closed && character !== "`" && /(?:^|[^\w$])(?:from|import)\s*\(?\s*$/u.test(code)) specifiers.push(value);
      code += "\"\"";
      index = cursor;
      continue;
    }
    if (/\s/u.test(character)) {
      if (!code.endsWith(" ")) code = `${code} `.slice(-64);
    } else {
      code = (code + character).slice(-64);
    }
    index += 1;
  }
  return specifiers;
}

async function projectExtensionTargets(project) {
  const directory = join(project, ".pi", "extensions");
  let names;
  try {
    names = await readdir(directory);
  } catch {
    return [];
  }
  const targets = [];
  for (const name of names.sort()) {
    if (!/\.(?:js|mjs|ts)$/u.test(name)) continue;
    const file = join(directory, name);
    const details = await lstat(file).catch(() => null);
    if (details === null || !details.isFile() || details.size > MAX_EXTENSION_BYTES) continue;
    const text = await readFile(file, "utf8").catch(() => "");
    // 解码后的模块路径按 / 归一化比对守卫后缀（Windows 路径常写成 \\）。
    for (const specifier of moduleSpecifiers(text)) {
      if (!specifier.replaceAll("\\", "/").endsWith("hosts/pi/compaction-guard.js")) continue;
      targets.push({ file, path: isAbsolute(specifier) ? specifier : resolve(dirname(file), specifier) });
    }
  }
  return targets;
}

async function piItems(project) {
  const settingsPath = join(project, ".pi/settings.json");
  const loaded = await readJson(settingsPath);
  const install = piExtensionFix(project);
  let extension;
  if (loaded.state === "malformed" || loaded.state === "unreadable") {
    extension = item("extension", "unknown", settingsPath, `JSON cannot be read from ${settingsPath}`, install);
  } else {
    const entries = Array.isArray(loaded.value?.extensions) ? loaded.value.extensions : [];
    const candidates = entries
      .filter((entry) => typeof entry === "string")
      .filter((entry) => entry.replaceAll("\\", "/").endsWith("hosts/pi/compaction-guard.js"));
    let existing = null;
    for (const entry of candidates) {
      const path = isAbsolute(entry) ? entry : resolve(project, entry);
      if (await pathExists(path)) existing = path;
    }
    const projectTargets = await projectExtensionTargets(project);
    let projectExisting = null;
    for (const target of projectTargets) {
      if (await pathExists(target.path)) projectExisting = target;
    }
    extension = existing !== null
      ? item("extension", "ok", settingsPath, `pi extension exists at ${existing}`)
      : projectExisting !== null
        ? item("extension", "ok", projectExisting.file, `project extension re-exports ${projectExisting.path}`)
        : candidates.length > 0 || projectTargets.length > 0
          ? item("extension", "different", settingsPath, "pi extension path does not exist", install)
          : item("extension", "missing", settingsPath, "pi compaction guard extension is missing", install);
  }

  let trigger;
  if (loaded.state === "malformed" || loaded.state === "unreadable") {
    trigger = item("trigger70", "unknown", settingsPath, `JSON cannot be read from ${settingsPath}`, piTriggerFix(project));
  } else if (loaded.value?.compaction?.enabled === false) {
    trigger = item("trigger70", "different", settingsPath, "compaction.enabled is false", piTriggerFix(project));
  } else {
    const overrides = loaded.value?.compaction?.modelOverrides;
    const count = isObject(overrides)
      ? Object.values(overrides).filter((entry) =>
          isObject(entry) && Number.isSafeInteger(entry.reserveTokens) && entry.reserveTokens > 0).length
      : 0;
    trigger = count === 0
      ? item("trigger70", "missing", settingsPath, "compaction.modelOverrides is missing", piTriggerFix(project))
      : item("trigger70", "unknown", settingsPath, `compaction.modelOverrides configures ${count} model(s); pi model windows must still be queried to verify 70%`, piTriggerFix(project));
  }

  const mcpPath = join(project, ".pi/mcp.json");
  const mcpLoaded = await readJson(mcpPath);
  let mcp;
  if (mcpLoaded.state === "malformed" || mcpLoaded.state === "unreadable") {
    mcp = item("mcp", "unknown", mcpPath, `JSON cannot be read from ${mcpPath}`, piSetupFix(project));
  } else {
    const configured = mcpLoaded.value?.mcpServers?.["pm-skill"];
    if (!isObject(configured)) {
      mcp = item("mcp", "missing", mcpPath, "mcpServers.pm-skill is missing", piSetupFix(project));
    } else if (configured.enabled === false) {
      mcp = item("mcp", "different", mcpPath, "mcpServers.pm-skill is disabled", piSetupFix(project));
    } else {
      const commandPath = typeof configured.command === "string" && !isAbsolute(configured.command)
        ? resolve(project, configured.command)
        : configured.command;
      const commandOk = configured.command === "node" ||
        (typeof commandPath === "string" && await regularFileExists(commandPath));
      let serverOk = false;
      for (const argument of Array.isArray(configured.args) ? configured.args : []) {
        if (typeof argument !== "string" ||
            !argument.replaceAll("\\", "/").endsWith("src/mcp-server.js")) continue;
        const path = isAbsolute(argument) ? argument : resolve(project, argument);
        if (await regularFileExists(path)) serverOk = true;
      }
      mcp = commandOk && serverOk
        ? item("mcp", "ok", mcpPath, "pm-skill MCP server is configured")
        : item("mcp", "different", mcpPath, "mcpServers.pm-skill command or args are invalid", piSetupFix(project));
    }
  }

  const agentsPath = join(project, "AGENTS.md");
  let bootstrap;
  try {
    const bytes = await readFile(agentsPath);
    const inspected = inspectBootstrapBlock(bytes);
    bootstrap = inspected.status === "current"
      ? item("bootstrap", "ok", agentsPath, "pm-skill bootstrap block is current")
      : inspected.status === "missing"
        ? item("bootstrap", "missing", agentsPath, "pm-skill bootstrap block is missing", piSetupFix(project))
        : item("bootstrap", "different", agentsPath, `pm-skill bootstrap block is ${inspected.status}`, piSetupFix(project));
  } catch (error) {
    bootstrap = error?.code === "ENOENT"
      ? item("bootstrap", "missing", agentsPath, "pm-skill bootstrap block is missing", piSetupFix(project))
      : item("bootstrap", "unknown", agentsPath, `AGENTS.md cannot be read from ${agentsPath}`, piSetupFix(project));
  }
  return [extension, trigger, mcp, bootstrap];
}

// 守卫无法生成期望配置（如守卫按设计拒绝 win32）时，逐项报告 unknown 并附原因与启用文档。
function unavailableItems(host, project, message) {
  const detail = `无法生成期望配置：${message}`;
  if (host === "claude-code") {
    const install = claudeFix(project);
    return ["trigger70", "hook.PreCompact", "hook.Stop", "hook.SessionStart"]
      .map((id) => item(id, "unknown", join(project, ".claude/settings.local.json"), detail, install));
  }
  const install = antigravityHookFix(project);
  return ["hook.PreInvocation", "hook.SessionStart", "trigger70"]
    .map((id) => item(id, "unknown", join(project, ".agents/hooks.json"), detail, install));
}

export async function check({ project, host, environment = process.env, generate = generatedHooks } = {}) {
  const root = await projectDirectory(project);
  if (!HOSTS.has(host)) throw invalid("host must be claude-code, pi, or antigravity");
  let items;
  if (host === "pi") {
    items = await piItems(root);
  } else {
    let expectation = null;
    try {
      expectation = generate(host, root);
    } catch (error) {
      items = unavailableItems(host, root, error?.message ?? String(error));
    }
    if (expectation !== null) {
      items = host === "claude-code"
        ? await claudeItems(root, expectation)
        : await antigravityItems(root, environment, expectation);
    }
  }
  return {
    project: root,
    host,
    ok: items.every(({ status }) => status === "ok"),
    items,
  };
}

export async function run(argv, options = {}) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  return check({
    project: parsed.options.project,
    host: parsed.options.host,
    environment: options.environment ?? process.env,
  });
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message = typeof error?.message === "string" && error.message.length > 0
    ? error.message
    : "operation failed";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}

const isMain = isMainModule(import.meta.url);
if (isMain) {
  try {
    process.stdout.write(`${JSON.stringify(await run(process.argv.slice(2)))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
