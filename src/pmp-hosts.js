import { basename } from "node:path";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseCommand(text) {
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
      if (character === '"') state = "plain";
      else if (character === "\\") {
        if (index + 1 >= text.length) return null;
        const next = text[index + 1];
        if (["$", "`", '"', "\\", "\n"].includes(next)) {
          index += 1;
          if (next !== "\n") current += next;
        } else current += character;
      } else current += character;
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

export function quoteCommand(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

export function pmpSubmitCommand({ node, script, host = "codex", project }) {
  const values = [node, script, "--host", host];
  if (project !== undefined && project !== null) values.push("--project", project);
  return values.map(quoteCommand).join(" ");
}

export function isPmpSubmitArgs(args, host, { projectOptional = false } = {}) {
  if (!Array.isArray(args) || !args.every((item) => typeof item === "string")) return false;
  const validLength = projectOptional ? args.length === 3 || args.length === 5 : args.length === 5;
  if (!validLength || !args[0].replaceAll("\\", "/").endsWith("/src/pmp-submit.js")) return false;
  if (args[1] !== "--host" || args[2] !== host) return false;
  return args.length === 3 || args[3] === "--project";
}

export function isCodexPmpCommand(value) {
  const argv = parseCommand(value);
  if (argv === null || argv.map(quoteCommand).join(" ") !== value) return false;
  const binary = basename(argv[0]?.replaceAll("\\", "/") ?? "").toLowerCase();
  return (binary === "node" || binary === "node.exe") &&
    isPmpSubmitArgs(argv.slice(1), "codex", { projectOptional: true });
}

/** 合并本工具的钩子；remove 时只删与 command 完全相同的一条。 */
export function mergeCodexHooks(current, command, { remove = false } = {}) {
  if (!isObject(current)) throw new Error("hooks.json 必须是 JSON 对象");
  if (Object.hasOwn(current, "hooks") && !isObject(current.hooks)) {
    throw new Error("hooks 必须是对象");
  }
  const hooks = { ...(current.hooks ?? {}) };
  const groups = hooks.UserPromptSubmit;
  if (groups !== undefined && !Array.isArray(groups)) {
    throw new Error("hooks.UserPromptSubmit 必须是数组");
  }
  const kept = [];
  for (const group of groups ?? []) {
    if (!isObject(group) || !Array.isArray(group.hooks)) {
      throw new Error("hooks.UserPromptSubmit 项必须包含 hooks 数组");
    }
    const remaining = group.hooks.filter((hook) => remove
      ? hook?.command !== command
      : !isCodexPmpCommand(hook?.command));
    if (remaining.length > 0) kept.push({ ...group, hooks: remaining });
  }
  if (!remove) kept.push({ hooks: [{ type: "command", command, timeout: 15 }] });
  if (kept.length > 0) hooks.UserPromptSubmit = kept;
  else delete hooks.UserPromptSubmit;
  const result = { ...current, hooks };
  if (Object.keys(hooks).length === 0 && !Object.hasOwn(current, "hooks")) delete result.hooks;
  return result;
}
