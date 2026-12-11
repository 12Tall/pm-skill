import { invalidKeysMessage } from "./key-errors.js";
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import { EFFORT_LEVELS } from "./task-models.js";
import { probePiOptions, requiredPiOptions } from "./pi-help.js";
import {
  freezeProcessTree,
  readProcessIdentity,
  resumeProcessTree,
  signalProcessTree,
} from "./process-freeze.js";
import {
  assertCgroupRoot,
  createTaskCgroup,
  enrollProcessInCgroup,
  freezeTaskCgroup,
  removeTaskCgroup,
  sanitizedControlEnv,
  terminateTaskCgroup,
  unfreezeTaskCgroup,
} from "./cgroup-freeze.js";

const MODEL_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PI_TASK_KEYS = [
  "cli",
  "model",
  "effort",
  "mode",
  "cwd",
  "prompt",
  "timeoutSeconds",
  "sandbox",
];
const COMMAND_TASK_KEYS = ["command", "cwd", "prompt", "timeoutSeconds"];
const DISPATCH_TASK_KEYS = [
  "cli",
  "mode",
  "cwd",
  "prompt",
  "timeoutSeconds",
  "sandbox",
];
const TASK_KEYS = [...new Set([...PI_TASK_KEYS, ...COMMAND_TASK_KEYS])];
const OPTION_KEYS = [
  "launch",
  "logFile",
  "killGraceMs",
  "gitDir",
  "signal",
  "onControl",
  "cgroupRoot",
  "onCgroup",
];
const READ_TOOLS = "read,grep,find,ls";
const WRITE_TOOLS = "read,grep,find,ls,bash,edit,write";
const MAX_TIMEOUT_SECONDS = 2_147_483;
const MAX_COMMAND_STDOUT_BYTES = 4 * 1024 * 1024;
const EFFORT_LEVEL_SET = new Set(EFFORT_LEVELS);
const AGENT_PROMPT_INDICES = new WeakMap();

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function plainDataObject(value, allowed, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be an object`);
  }
  const keys = Reflect.ownKeys(value);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string" ||
      !allowed.includes(key) ||
      !descriptor?.enumerable ||
      !("value" in descriptor)
    ) {
      throw invalid(invalidKeysMessage(name, keys, [], allowed));
    }
  }
  return value;
}

function requiredOwn(value, key, name) {
  if (!Object.hasOwn(value, key)) {
    throw invalid(`${name}.${key} is required`);
  }
  return value[key];
}

function absolutePath(value, name) {
  if (typeof value !== "string" || !isAbsolute(value)) {
    throw invalid(`${name} must be an absolute path`);
  }
  return value;
}

function executableInPath(name, environment = process.env) {
  const pathValue = environment.PATH;
  if (typeof pathValue !== "string") return null;
  for (const directory of pathValue.split(":")) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch {
      // Try the next PATH entry.
    }
  }
  return null;
}

function enclosingPm(path) {
  const parts = path.split("/");
  const index = parts.indexOf(".pm");
  if (index <= 0) return null;
  return `/${parts.slice(1, index + 1).join("/")}`;
}

export function commonGitDir(cwd) {
  let stat;
  try {
    stat = lstatSync(join(cwd, ".git"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw invalid("Git metadata could not be inspected");
  }
  if (!stat.isFile()) return null;
  const result = spawnSync(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd, encoding: "utf8", shell: false },
  );
  if (result.status !== 0 || result.error || result.stdout.trim().length === 0) {
    throw invalid("Git metadata could not be inspected");
  }
  const value = result.stdout.trim();
  if (!isAbsolute(value)) {
    throw invalid("Git metadata could not be inspected");
  }
  try {
    return realpathSync(value);
  } catch {
    throw invalid("Git metadata could not be inspected");
  }
}

function dataArgv(value, name, { allowEmpty = false } = {}) {
  if (!Array.isArray(value)) {
    throw invalid(`${name} must be a non-empty argv array`);
  }
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  const length = lengthDescriptor?.value;
  if (
    !Object.hasOwn(lengthDescriptor ?? {}, "value") ||
    !Number.isSafeInteger(length) ||
    (!allowEmpty && length === 0) ||
    Reflect.ownKeys(value).length !== length + 1
  ) {
    throw invalid(`${name} must be a non-empty argv array`);
  }
  const result = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, "value")) {
      throw invalid(`${name} must be a non-empty argv array`);
    }
    const element = descriptor.value;
    if (typeof element !== "string") {
      throw invalid(`${name} must be a non-empty argv array`);
    }
    result.push(element);
  }
  return result;
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function zeroUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

function taskCwd(value) {
  const cwdValue = requiredOwn(value, "cwd", "task");
  absolutePath(cwdValue, "task.cwd");
  try {
    const cwd = realpathSync(cwdValue);
    if (!statSync(cwd).isDirectory()) throw new Error("not a directory");
    return cwd;
  } catch {
    throw invalid("task.cwd must be an existing directory");
  }
}

function taskTimeout(value) {
  const timeoutSeconds = Object.hasOwn(value, "timeoutSeconds")
    ? value.timeoutSeconds
    : 1800;
  if (
    !Number.isSafeInteger(timeoutSeconds) ||
    timeoutSeconds < 0 ||
    timeoutSeconds > MAX_TIMEOUT_SECONDS
  ) {
    throw invalid("task.timeoutSeconds is invalid");
  }
  return timeoutSeconds;
}

function commandTask(value) {
  return Object.hasOwn(value, "command");
}

export function validateTask(value) {
  const task = plainDataObject(value, TASK_KEYS, "task");
  if (commandTask(task)) {
    if (
      ["cli", "model", "effort", "mode", "sandbox"].some((key) =>
        Object.hasOwn(task, key),
      )
    ) {
      throw invalid("command tasks cannot use pi preset fields");
    }
    const command = dataArgv(task.command, "task.command");
    if (command[0].trim().length === 0 || command.some((part) => part.includes("\0"))) {
      throw invalid("task.command is invalid");
    }
    const cwd = taskCwd(task);
    const prompt = Object.hasOwn(task, "prompt") ? task.prompt : null;
    if (
      prompt !== null &&
      (typeof prompt !== "string" || prompt.trim().length === 0 || prompt.includes("\0"))
    ) {
      throw invalid("task.prompt is invalid");
    }
    const hasPlaceholder = command.includes("{prompt}");
    if (hasPlaceholder && prompt === null) {
      throw invalid("task.prompt is required by the command placeholder");
    }
    if (
      hasPlaceholder &&
      Buffer.byteLength(prompt, "utf8") > 100000
    ) {
      throw invalid("task.prompt is invalid");
    }
    return {
      command: [...command],
      cwd,
      prompt,
      timeoutSeconds: taskTimeout(task),
    };
  }

  const cli = requiredOwn(task, "cli", "task");
  if (typeof cli !== "string" || cli.trim().length === 0) {
    throw invalid("task.cli is invalid");
  }
  if (cli !== "pi") {
    throw codedError("UNSUPPORTED_CLI", "task CLI is not supported");
  }

  const model = requiredOwn(task, "model", "task");
  if (typeof model !== "string" || !MODEL_PATTERN.test(model)) {
    throw invalid("task.model is invalid");
  }

  const hasEffort = Object.hasOwn(task, "effort");
  const effort = hasEffort ? task.effort : null;
  if (hasEffort && !EFFORT_LEVEL_SET.has(effort)) {
    throw invalid("task.effort is invalid");
  }

  const mode = requiredOwn(task, "mode", "task");
  if (mode !== "read-only" && mode !== "write") {
    throw invalid("task.mode is invalid");
  }

  const prompt = requiredOwn(task, "prompt", "task");
  if (
    typeof prompt !== "string" ||
    prompt.trim().length === 0 ||
    prompt.includes("\0") ||
    Buffer.byteLength(prompt, "utf8") > 100000
  ) {
    throw invalid("task.prompt is invalid");
  }

  const sandbox = Object.hasOwn(task, "sandbox") ? task.sandbox : "bwrap";
  if (sandbox !== "bwrap" && sandbox !== "none") {
    throw invalid("task.sandbox is invalid");
  }

  return {
    cli,
    model,
    ...(hasEffort ? { effort } : {}),
    mode,
    cwd: taskCwd(task),
    prompt,
    timeoutSeconds: taskTimeout(task),
    sandbox,
  };
}

export function validateKindTask(value) {
  const task = plainDataObject(value, DISPATCH_TASK_KEYS, "task");
  const hasCli = Object.hasOwn(task, "cli");
  if (hasCli) {
    if (typeof task.cli !== "string" || task.cli.trim().length === 0) {
      throw invalid("task.cli is invalid");
    }
    if (task.cli !== "pi") {
      throw codedError("UNSUPPORTED_CLI", "task CLI is not supported");
    }
  }

  const mode = requiredOwn(task, "mode", "task");
  if (mode !== "read-only" && mode !== "write") {
    throw invalid("task.mode is invalid");
  }
  const prompt = requiredOwn(task, "prompt", "task");
  if (
    typeof prompt !== "string" ||
    prompt.trim().length === 0 ||
    prompt.includes("\0") ||
    Buffer.byteLength(prompt, "utf8") > 100000
  ) {
    throw invalid("task.prompt is invalid");
  }
  if (
    Object.hasOwn(task, "sandbox") &&
    task.sandbox !== "bwrap" &&
    task.sandbox !== "none"
  ) {
    throw invalid("task.sandbox is invalid");
  }

  return {
    ...(hasCli ? { cli: task.cli } : {}),
    mode,
    cwd: taskCwd(task),
    prompt,
    timeoutSeconds: taskTimeout(task),
    ...(Object.hasOwn(task, "sandbox") ? { sandbox: task.sandbox } : {}),
  };
}

export function assertKindHeadless(task, selected) {
  if (selected.via === "pi") return;
  if (
    selected.via === "host" ||
    selected.via === "advisor" ||
    (selected.via === "agent" && Object.hasOwn(task, "cli"))
  ) {
    throw codedError(
      "KIND_NOT_HEADLESS",
      "task kind is not configured for headless pi",
    );
  }
  if (selected.via !== "agent") {
    throw invalid("task model dispatch is invalid");
  }
}

export function assertAgentModeSupported(task, selected) {
  if (
    selected.via === "agent" &&
    !Object.hasOwn(selected.commands, task.mode)
  ) {
    throw codedError(
      "AGENT_MODE_UNSUPPORTED",
      "configured agent does not support the task mode",
    );
  }
}

export function assertAgentSandboxSupported(task, selected) {
  if (selected.via === "agent" && task.sandbox === "bwrap") {
    throw codedError(
      "SANDBOX_UNSUPPORTED",
      "configured agent commands do not support bwrap",
    );
  }
}

function substitutedAgentCommand(command, selected) {
  const replacements = {
    "{provider}": selected.provider,
    "{model}": selected.model,
    "{effort}": selected.effort,
  };
  return command.map((element) =>
    element.replace(
      /\{provider\}|\{model\}|\{effort\}/g,
      (placeholder) => replacements[placeholder],
    ),
  );
}

export function markAgentPromptIndex(task, promptIndex) {
  if (
    task === null ||
    typeof task !== "object" ||
    !Array.isArray(task.command) ||
    !Number.isSafeInteger(promptIndex) ||
    promptIndex < -1 ||
    promptIndex >= task.command.length ||
    (promptIndex >= 0 && task.command[promptIndex] !== "{prompt}")
  ) {
    throw invalid("agent prompt index is invalid");
  }
  AGENT_PROMPT_INDICES.set(task, promptIndex);
  return task;
}

export function agentPromptIndexOf(task) {
  return task === null || typeof task !== "object"
    ? undefined
    : AGENT_PROMPT_INDICES.get(task);
}

export function materializeKindTask(task, selected) {
  if (selected.via === "pi") {
    return {
      task: validateTask({
        cli: "pi",
        model: `${selected.provider}/${selected.model}`,
        effort: selected.effort,
        mode: task.mode,
        cwd: task.cwd,
        prompt: task.prompt,
        timeoutSeconds: task.timeoutSeconds,
        sandbox: task.sandbox ?? "bwrap",
      }),
      dispatch: { kind: selected.kind, effort: selected.effort },
    };
  }

  const template = selected.commands[task.mode];
  const effortPassed = template.some((element) => element.includes("{effort}"));
  const promptIndex = template.indexOf("{prompt}");
  const materialized = validateTask({
    command: substitutedAgentCommand(template, selected),
    cwd: task.cwd,
    prompt: task.prompt,
    timeoutSeconds: task.timeoutSeconds,
  });
  markAgentPromptIndex(materialized, promptIndex);
  return {
    task: materialized,
    dispatch: {
      kind: selected.kind,
      effort: effortPassed ? selected.effort : null,
      agent: selected.agent,
    },
    promptIndex,
  };
}

export function resolveKindTask(taskValue, selected) {
  const task = validateKindTask(taskValue);
  assertKindHeadless(task, selected);
  assertAgentModeSupported(task, selected);
  assertAgentSandboxSupported(task, selected);
  return materializeKindTask(task, selected);
}

export function buildWorkerArgv(value) {
  const task = validateTask(value);
  if (commandTask(task)) {
    throw invalid("buildWorkerArgv only supports pi preset tasks");
  }
  const argv = ["--mode", "json", "--model", task.model];
  if (Object.hasOwn(task, "effort")) {
    argv.push("--thinking", task.effort);
  }
  argv.push(
    "--tools",
    task.mode === "read-only" ? READ_TOOLS : WRITE_TOOLS,
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-mcp",
    "--no-approve",
    "--",
    task.prompt,
  );
  return argv;
}

export function buildSandboxArgv(options) {
  const value = plainDataObject(
    options,
    [
      "mode",
      "cwd",
      "command",
      "home",
      "nodeRoot",
      "agentDir",
      "gitDir",
      "network",
    ],
    "sandbox options",
  );
  for (const key of ["mode", "cwd", "command", "home", "nodeRoot", "network"]) {
    requiredOwn(value, key, "sandbox options");
  }
  if (value.mode !== "read-only" && value.mode !== "write") {
    throw invalid("sandbox mode is invalid");
  }
  const cwd = absolutePath(value.cwd, "sandbox cwd");
  const home = absolutePath(value.home, "sandbox home");
  const nodeRoot = absolutePath(value.nodeRoot, "sandbox nodeRoot");
  const command = dataArgv(value.command, "sandbox command");
  const agentDir = Object.hasOwn(value, "agentDir") ? value.agentDir : null;
  const gitDir = Object.hasOwn(value, "gitDir") ? value.gitDir : null;
  if (agentDir !== null) absolutePath(agentDir, "sandbox agentDir");
  if (gitDir !== null) absolutePath(gitDir, "sandbox gitDir");
  if (typeof value.network !== "boolean") {
    throw invalid("sandbox network must be a boolean");
  }

  const argv = [
    "--die-with-parent",
    "--new-session",
    "--unshare-pid",
    "--unshare-ipc",
  ];
  if (!value.network) argv.push("--unshare-net");
  argv.push(
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/run/user",
    "--tmpfs",
    "/home",
  );
  if (!home.startsWith("/home/")) argv.push("--tmpfs", home);
  const enclosingMetadata = enclosingPm(cwd);
  if (enclosingMetadata !== null) argv.push("--tmpfs", enclosingMetadata);
  argv.push("--ro-bind", nodeRoot, nodeRoot);
  if (agentDir !== null) {
    argv.push(
      "--overlay-src",
      agentDir,
      "--tmp-overlay",
      agentDir,
      "--tmpfs",
      join(agentDir, "sessions"),
    );
  }
  if (gitDir !== null) argv.push("--ro-bind", gitDir, gitDir);
  argv.push(value.mode === "write" ? "--bind" : "--ro-bind", cwd, cwd);
  const dotGit = join(cwd, ".git");
  if (existsSync(dotGit)) argv.push("--ro-bind", dotGit, dotGit);
  const projectMetadata = join(cwd, ".pm");
  if (existsSync(projectMetadata)) argv.push("--tmpfs", projectMetadata);

  const pathEntries = [join(nodeRoot, "bin")];
  if (agentDir !== null) pathEntries.push(join(agentDir, "bin"));
  pathEntries.push("/usr/bin", "/bin");
  argv.push(
    "--chdir",
    cwd,
    "--clearenv",
    "--setenv",
    "HOME",
    home,
    "--setenv",
    "PATH",
    pathEntries.join(":"),
    "--setenv",
    "LANG",
    "C.UTF-8",
    "--setenv",
    "GIT_OPTIONAL_LOCKS",
    "0",
    "--",
    ...command,
  );
  return argv;
}

export function createEventReader() {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let settled = false;
  let aborted = false;
  let stopReason = null;
  let provider = null;
  let model = null;
  let text = "";
  let errorMessage = null;
  let turns = 0;
  const usage = zeroUsage();
  let malformedLines = 0;
  let ended = false;

  function processLine(rawLine) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      malformedLines += 1;
      return;
    }
    if (event === null || typeof event !== "object" || Array.isArray(event)) {
      malformedLines += 1;
      return;
    }
    if (event.type === "agent_start") {
      settled = false;
      aborted = false;
      return;
    }
    if (event.type === "agent_settled") {
      settled = true;
      aborted = event.aborted === true;
      return;
    }
    if (event.type !== "message_end") return;
    const message = event.message;
    if (message === null || typeof message !== "object" || message.role !== "assistant") {
      return;
    }

    turns += 1;
    const messageUsage =
      message.usage !== null && typeof message.usage === "object"
        ? message.usage
        : {};
    usage.input += finiteNumber(messageUsage.input);
    usage.output += finiteNumber(messageUsage.output);
    usage.cacheRead += finiteNumber(messageUsage.cacheRead);
    usage.cacheWrite += finiteNumber(messageUsage.cacheWrite);
    const cost =
      messageUsage.cost !== null && typeof messageUsage.cost === "object"
        ? messageUsage.cost
        : {};
    usage.cost += finiteNumber(cost.total);

    stopReason = typeof message.stopReason === "string" ? message.stopReason : null;
    provider = typeof message.provider === "string" ? message.provider : null;
    model = typeof message.model === "string" ? message.model : null;
    errorMessage =
      typeof message.errorMessage === "string" ? message.errorMessage : null;
    text = Array.isArray(message.content)
      ? message.content
          .filter(
            (part) =>
              part !== null &&
              typeof part === "object" &&
              part.type === "text" &&
              typeof part.text === "string",
          )
          .map((part) => part.text)
          .join("")
      : "";
  }

  function consume(textChunk) {
    pending += textChunk;
    let newline = pending.indexOf("\n");
    while (newline !== -1) {
      processLine(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
    }
  }

  return {
    push(chunk) {
      if (ended) throw invalid("event reader has ended");
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      consume(decoder.write(buffer));
    },
    end() {
      if (!ended) {
        ended = true;
        consume(decoder.end());
        if (pending.length > 0) processLine(pending);
        pending = "";
      }
      return {
        settled,
        aborted,
        stopReason,
        provider,
        model,
        text,
        errorMessage,
        turns,
        usage: { ...usage },
        malformedLines,
      };
    },
  };
}

function isAbortSignal(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.aborted === "boolean" &&
    typeof value.addEventListener === "function" &&
    typeof value.removeEventListener === "function"
  );
}

function validateRunOptions(value) {
  const options = plainDataObject(value, OPTION_KEYS, "worker options");
  if (Object.hasOwn(options, "launch") && typeof options.launch !== "function") {
    throw invalid("worker launch must be a function");
  }
  const logFile = Object.hasOwn(options, "logFile") ? options.logFile : null;
  if (logFile !== null) absolutePath(logFile, "worker logFile");
  const killGraceMs = Object.hasOwn(options, "killGraceMs")
    ? options.killGraceMs
    : 5000;
  if (!Number.isSafeInteger(killGraceMs) || killGraceMs < 0 || killGraceMs > 60000) {
    throw invalid("worker killGraceMs is invalid");
  }
  const gitDir = Object.hasOwn(options, "gitDir") ? options.gitDir : null;
  if (gitDir !== null) absolutePath(gitDir, "worker gitDir");
  const signal = Object.hasOwn(options, "signal") ? options.signal : null;
  if (signal !== null && !isAbortSignal(signal)) {
    throw invalid("worker signal is invalid");
  }
  const cgroupRoot = options.cgroupRoot ?? null;
  if (cgroupRoot !== null && (typeof cgroupRoot !== "string" || cgroupRoot.trim() === "" || cgroupRoot.includes("\0"))) {
    throw invalid("worker cgroupRoot is invalid");
  }
  const onCgroup = options.onCgroup ?? null;
  if (onCgroup !== null && typeof onCgroup !== "function") throw invalid("worker onCgroup is invalid");
  const onControl = Object.hasOwn(options, "onControl")
    ? options.onControl
    : null;
  if (onControl !== null && typeof onControl !== "function") {
    throw invalid("worker onControl is invalid");
  }
  return {
    launch: options.launch ?? null,
    logFile,
    killGraceMs,
    gitDir,
    signal,
    onControl,
    cgroupRoot,
    onCgroup,
  };
}

function openLog(path) {
  if (path === null) return null;
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let fd;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | noFollow,
      0o600,
    );
    chmodSync(path, 0o600);
    return fd;
  } catch {
    if (fd !== undefined) closeSync(fd);
    throw invalid("worker logFile could not be opened");
  }
}

function defaultLaunch(task, argv, gitDir) {
  if (commandTask(task)) {
    return { command: argv[0], args: argv.slice(1) };
  }

  let bwrap = null;
  if (task.sandbox === "bwrap") {
    bwrap = executableInPath("bwrap");
    if (bwrap === null) {
      throw codedError("SANDBOX_UNAVAILABLE", "sandbox executable is unavailable");
    }
  }
  const pi = executableInPath("pi");
  if (pi === null) {
    throw codedError("CLI_UNAVAILABLE", "worker CLI is unavailable");
  }
  const probe = probePiOptions(pi, requiredPiOptions(argv));
  if (!probe.ok) {
    throw codedError("PI_UNSUPPORTED", probe.detail);
  }
  if (task.sandbox === "none") {
    return { command: pi, args: argv };
  }

  const executable = realpathSync(process.execPath);
  const nodeRoot = dirname(dirname(executable));
  const home = homedir();
  const agentDir = join(home, ".pi", "agent");
  return {
    command: bwrap,
    args: buildSandboxArgv({
      mode: task.mode,
      cwd: task.cwd,
      command: [pi, ...argv],
      home,
      nodeRoot,
      agentDir,
      gitDir,
      network: true,
    }),
  };
}

function validateInvocation(value) {
  const invocation = plainDataObject(value, ["command", "args", "env"], "launch result");
  const command = requiredOwn(invocation, "command", "launch result");
  const args = requiredOwn(invocation, "args", "launch result");
  if (typeof command !== "string" || command.length === 0) {
    throw invalid("launch command is invalid");
  }
  const checkedArgs = dataArgv(args, "launch args", { allowEmpty: true });
  if (
    Object.hasOwn(invocation, "env") &&
    (invocation.env === null || typeof invocation.env !== "object" || Array.isArray(invocation.env))
  ) {
    throw invalid("launch env is invalid");
  }
  return {
    command,
    args: checkedArgs,
    env: Object.hasOwn(invocation, "env") ? invocation.env : process.env,
  };
}

const CGROUP_GATE_SOURCE = `
import { spawn } from "node:child_process";
import { closeSync, createReadStream, readFileSync, writeSync } from "node:fs";
import { posix } from "node:path";
const safeWrite = (text) => { try { writeSync(4, text); } catch {} };
const safeClose = (fd) => { try { closeSync(fd); } catch {} };
safeWrite("READY\\n");
let command = "";
const input = createReadStream(null, { fd: 3, autoClose: false, encoding: "utf8" });
input.on("error", () => { safeClose(4); process.exit(125); });
input.on("data", (chunk) => { command += chunk; });
input.once("end", () => {
  safeClose(3);
  if (!command.startsWith("GO\\n")) {
    safeClose(4);
    process.exit(125);
  }
  let payload;
  try {
    payload = JSON.parse(command.slice(3));
  } catch {
    safeClose(4);
    process.exit(125);
  }
  let coord = "";
  try {
    const line = readFileSync("/proc/self/cgroup", "utf8").split("\\n").find((value) => value.startsWith("0::"));
    if (line) {
      const raw = line.slice(3).trim();
      coord = posix.normalize(raw.startsWith("/") ? raw : "/" + raw);
    }
  } catch {}
  if (!(coord === payload.coord || coord.startsWith(payload.coord + "/"))) {
    safeWrite("CGROUP_ERROR\\n");
    safeClose(4);
    process.exit(125);
  }
  let target;
  try {
    target = spawn(payload.command, payload.args, {
      cwd: payload.cwd,
      env: payload.env,
      shell: false,
      stdio: ["inherit", "inherit", "inherit"],
    });
  } catch {
    safeWrite("SPAWN_ERROR\\n");
    safeClose(4);
    process.exit(127);
  }
  let settled = false;
  target.once("spawn", () => {
    if (settled) return;
    settled = true;
    process.on("SIGTERM", () => {});
    process.on("SIGINT", () => {});
    safeWrite("SPAWNED\\n");
    safeClose(4);
  });
  target.once("error", () => {
    if (settled) return;
    settled = true;
    safeWrite("SPAWN_ERROR\\n");
    safeClose(4);
    process.exit(127);
  });
  target.once("exit", (code, signal) => {
    safeClose(4);
    if (signal) {
      process.removeAllListeners(signal);
      try { process.kill(process.pid, signal); } catch { process.exit(128); }
    } else {
      process.exit(code ?? 1);
    }
  });
});
`;

function killProcessGroup(child, signal) {
  if (!child || child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // The process already exited.
    }
  }
}

export async function runWorker(taskValue, optionsValue = {}) {
  const agentPromptIndex = AGENT_PROMPT_INDICES.get(taskValue);
  const task = validateTask(taskValue);
  const options = validateRunOptions(optionsValue);
  const isCommand = commandTask(task);
  const isAgentCommand = isCommand && agentPromptIndex !== undefined;
  if (
    isCommand &&
    agentPromptIndex !== undefined &&
    (agentPromptIndex < -1 ||
      agentPromptIndex >= task.command.length ||
      (agentPromptIndex >= 0 && task.command[agentPromptIndex] !== "{prompt}"))
  ) {
    throw invalid("agent prompt index is invalid");
  }
  const hasPlaceholder = isCommand && (
    agentPromptIndex === undefined
      ? task.command.includes("{prompt}")
      : agentPromptIndex >= 0
  );
  const argv = isCommand
    ? task.command.map((part, index) =>
        (agentPromptIndex === undefined
          ? part === "{prompt}"
          : index === agentPromptIndex)
          ? task.prompt
          : part,
      )
    : buildWorkerArgv(task);
  const stdinText = isCommand && task.prompt !== null && !hasPlaceholder
    ? task.prompt
    : null;
  const startedAt = performance.now();
  const reader = isCommand ? null : createEventReader();
  const stderrDecoder = new StringDecoder("utf8");
  const stdoutChunks = [];
  let retainedStdoutBytes = 0;
  let stdoutBytes = 0;
  let stdout = "";
  let stderr = "";
  let logFd = null;
  let child = null;
  let timedOut = false;
  let stopped = options.signal?.aborted === true;
  let spawnFailed = false;
  let exitCode = null;
  let closeSignal = null;
  let timeoutTimer = null;
  let timeoutStartedAt = null;
  let timeoutRemainingMs = task.timeoutSeconds * 1000;
  let killTimer = null;
  let finished = false;
  let childIdentity = null;
  let childIdentityInspectionFailed = false;
  let frozenHandle = null;
  let rollbackHandle = null;
  let taskCgroup = null;
  let cgroupRootInfo = null;
  let gateReleased = false;
  let gateSpawned = false;
  let cgroupFailure = null;
  const terminationTrees = [];
  let terminationRequested = false;
  let terminationPromise = null;
  let controlChain = Promise.resolve();

  function appendStderr(value) {
    stderr += value;
    if (stderr.length > 4000) stderr = stderr.slice(-4000);
  }

  function appendStdout(chunkValue) {
    const chunk = Buffer.isBuffer(chunkValue)
      ? chunkValue
      : Buffer.from(chunkValue);
    stdoutBytes += chunk.length;
    stdoutChunks.push(chunk);
    retainedStdoutBytes += chunk.length;
    while (retainedStdoutBytes > MAX_COMMAND_STDOUT_BYTES) {
      const excess = retainedStdoutBytes - MAX_COMMAND_STDOUT_BYTES;
      const first = stdoutChunks[0];
      if (first.length <= excess) {
        stdoutChunks.shift();
        retainedStdoutBytes -= first.length;
      } else {
        stdoutChunks[0] = first.subarray(excess);
        retainedStdoutBytes -= excess;
      }
    }
  }

  function decodeStdout() {
    let remainingContinuationBytes = stdoutBytes > MAX_COMMAND_STDOUT_BYTES ? 3 : 0;
    while (stdoutChunks.length > 0 && remainingContinuationBytes > 0) {
      const first = stdoutChunks[0];
      if (first.length === 0) {
        stdoutChunks.shift();
        continue;
      }
      if (first[0] < 0x80 || first[0] > 0xbf) break;
      stdoutChunks[0] = first.subarray(1);
      retainedStdoutBytes -= 1;
      remainingContinuationBytes -= 1;
    }
    const decoder = new StringDecoder("utf8");
    let text = "";
    while (stdoutChunks.length > 0) {
      const chunk = stdoutChunks.shift();
      retainedStdoutBytes -= chunk.length;
      text += decoder.write(chunk);
    }
    return text + decoder.end();
  }

  function signalRunningGroup(signal) {
    if (!child || finished) return;
    killProcessGroup(child, signal);
  }

  function serializeControl(operation) {
    const pending = controlChain.then(operation, operation);
    controlChain = pending.catch(() => {});
    return pending;
  }

  function disarmTimeout() {
    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (timeoutStartedAt !== null) {
      timeoutRemainingMs = Math.max(
        0,
        timeoutRemainingMs - (performance.now() - timeoutStartedAt),
      );
      timeoutStartedAt = null;
    }
  }

  function armTimeout() {
    if (
      task.timeoutSeconds === 0 ||
      finished ||
      terminationRequested ||
      frozenHandle !== null ||
      timeoutTimer !== null
    ) {
      return;
    }
    timeoutStartedAt = performance.now();
    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      timeoutStartedAt = null;
      timeoutRemainingMs = 0;
      if (finished) return;
      timedOut = true;
      void requestTermination();
    }, Math.max(0, timeoutRemainingMs));
    timeoutTimer.unref?.();
  }

  function signalTerminationTrees(signal) {
    for (const tree of terminationTrees) {
      try {
        signalProcessTree(tree, signal);
      } catch {}
    }
  }

  function signalTermination() {
    if (!child || finished) return;
    if (taskCgroup !== null) {
      void terminateTaskCgroup(taskCgroup, { killGraceMs: options.killGraceMs });
      return;
    }
    signalTerminationTrees("SIGTERM");
    signalRunningGroup("SIGTERM");
    if (options.killGraceMs === 0) {
      signalTerminationTrees("SIGKILL");
      signalRunningGroup("SIGKILL");
      return;
    }
    if (killTimer === null) {
      killTimer = setTimeout(() => {
        signalTerminationTrees("SIGKILL");
        signalRunningGroup("SIGKILL");
      }, options.killGraceMs);
      killTimer.unref?.();
    }
  }

  function mergeControlHandles(target, source) {
    if (!source) return target;
    const mergedProcesses = new Map();
    const mergedStopped = new Map();
    for (const group of [target?.processes ?? [], source.processes ?? []]) {
      for (const entry of group) {
        mergedProcesses.set(`${entry.pid}:${entry.startTime}`, entry);
      }
    }
    for (const group of [target?.stoppedByUs ?? [], source.stoppedByUs ?? []]) {
      for (const entry of group) {
        mergedStopped.set(`${entry.pid}:${entry.startTime}`, entry);
      }
    }
    return {
      root: target?.root ?? source.root ?? null,
      processes: [...mergedProcesses.values()],
      stoppedByUs: [...mergedStopped.values()],
    };
  }

  function requestTermination() {
    if (terminationPromise !== null) return terminationPromise;
    terminationRequested = true;
    disarmTimeout();
    if (taskCgroup !== null && !gateReleased && child?.stdio?.[3]) {
      try {
        child.stdio[3].destroy();
      } catch {}
    }
    terminationPromise = serializeControl(async () => {
      if (frozenHandle !== null) {
        try {
          if (frozenHandle.kind === "cgroup") {
            await unfreezeTaskCgroup(frozenHandle);
          } else {
            resumeProcessTree(frozenHandle);
          }
        } catch {
          // SIGKILL / cgroup.kill below remains the final bound if a process cannot be resumed.
        } finally {
          frozenHandle = null;
        }
      }
      if (rollbackHandle !== null) {
        try {
          if (rollbackHandle.kind === "cgroup") {
            await unfreezeTaskCgroup(rollbackHandle);
          } else {
            resumeProcessTree(rollbackHandle);
          }
        } catch {
          // SIGKILL / cgroup.kill below remains the final bound if a process cannot be resumed.
        } finally {
          rollbackHandle = null;
        }
      }
      if (taskCgroup !== null) {
        try {
          await terminateTaskCgroup(taskCgroup, { killGraceMs: options.killGraceMs });
        } catch {}
        if (!gateReleased && child && !finished) {
          signalRunningGroup("SIGKILL");
        }
        return;
      }
      signalTermination();
    });
    return terminationPromise;
  }

  async function pauseTask() {
    if (taskCgroup !== null) {
      if (!child || !gateSpawned || finished || terminationRequested) {
        throw codedError("CANNOT_PAUSE", "task process has not started or is ending");
      }
      if (frozenHandle !== null) {
        throw codedError("INVALID_STATE", "task process is already paused");
      }
      try {
        await freezeTaskCgroup(taskCgroup);
      } catch (error) {
        if (error?.unresumedHandle) rollbackHandle = error.unresumedHandle;
        throw error;
      }
      if (finished || terminationRequested) {
        try {
          await unfreezeTaskCgroup(taskCgroup);
        } catch (error) {
          rollbackHandle = error?.unresumedHandle ?? taskCgroup;
        }
        throw codedError("CANNOT_PAUSE", "task process is ending");
      }
      frozenHandle = taskCgroup;
      disarmTimeout();
      return;
    }
    if (process.platform !== "linux") {
      throw codedError("CANNOT_PAUSE", "process freezing is only supported on Linux");
    }
    if (!child || finished || terminationRequested) {
      throw codedError("CANNOT_PAUSE", "task process has not started or is ending");
    }
    if (frozenHandle !== null) {
      throw codedError("INVALID_STATE", "task process is already paused");
    }
    if (childIdentityInspectionFailed) {
      throw codedError("CANNOT_PAUSE", "task process could not be inspected");
    }
    if (childIdentity === null) {
      throw codedError("CANNOT_PAUSE", "task process has not started or is ending");
    }
    let handle;
    try {
      handle = await freezeProcessTree(childIdentity);
    } catch (error) {
      if (Array.isArray(error?.unresumed) && error.unresumed.length > 0) {
        const retained = error.unresumedHandle ?? {
          root: childIdentity,
          processes: error.unresumed.map((entry) => ({ ...entry, depth: 0 })),
          stoppedByUs: error.unresumed.map((entry) => ({ ...entry, depth: 0 })),
        };
        rollbackHandle = mergeControlHandles(rollbackHandle, retained);
        terminationTrees.push(retained);
      }
      throw error;
    }
    terminationTrees.push(handle);
    if (finished || terminationRequested) {
      try {
        resumeProcessTree(handle);
      } catch (error) {
        rollbackHandle = mergeControlHandles(
          rollbackHandle,
          error?.unresumedHandle ?? handle,
        );
      }
      throw codedError("CANNOT_PAUSE", "task process is ending");
    }
    frozenHandle = handle;
    disarmTimeout();
  }

  async function resumeTask() {
    if (taskCgroup !== null) {
      const wasFrozen = frozenHandle !== null;
      const handle = frozenHandle ?? rollbackHandle;
      if (handle !== null) {
        try {
          await unfreezeTaskCgroup(handle);
        } catch (error) {
          if (wasFrozen) frozenHandle = error?.unresumedHandle ?? handle;
          else rollbackHandle = error?.unresumedHandle ?? handle;
          throw error;
        }
      }
      frozenHandle = null;
      rollbackHandle = null;
      if (wasFrozen) armTimeout();
      return;
    }
    if (frozenHandle !== null) {
      try {
        resumeProcessTree(frozenHandle);
      } catch (error) {
        frozenHandle = error?.unresumedHandle ?? frozenHandle;
        throw error;
      }
      frozenHandle = null;
      if (rollbackHandle !== null) {
        try {
          resumeProcessTree(rollbackHandle);
          rollbackHandle = null;
        } catch (error) {
          rollbackHandle = error?.unresumedHandle ?? rollbackHandle;
          armTimeout();
          throw error;
        }
      }
      armTimeout();
      return;
    }
    if (rollbackHandle !== null) {
      try {
        resumeProcessTree(rollbackHandle);
        rollbackHandle = null;
      } catch (error) {
        rollbackHandle = error?.unresumedHandle ?? rollbackHandle;
        throw error;
      }
    }
  }

  const workerControl = Object.freeze({
    pause: () => serializeControl(pauseTask),
    resume: () => serializeControl(resumeTask),
    stop: () => {
      stopped = true;
      return requestTermination();
    },
  });

  const hostSignal = () => {
    void requestTermination();
  };
  const abortHandler = () => {
    if (finished) return;
    stopped = true;
    void requestTermination();
  };
  process.on("SIGINT", hostSignal);
  process.on("SIGTERM", hostSignal);
  options.signal?.addEventListener("abort", abortHandler, { once: true });

  try {
    if (!stopped) {
      if (options.cgroupRoot !== null) cgroupRootInfo = await assertCgroupRoot(options.cgroupRoot, [task.cwd, options.logFile].filter(Boolean));
      logFd = openLog(options.logFile);
      let invocation;
      try {
        const taskCopy = isCommand
          ? { ...task, command: [...task.command] }
          : { ...task };
        const launched = options.launch
          ? options.launch({ task: taskCopy, argv: [...argv] })
          : defaultLaunch(task, argv, options.gitDir);
        invocation = validateInvocation(launched);
      } catch (error) {
        if (
          error?.code === "SANDBOX_UNAVAILABLE" ||
          error?.code === "CLI_UNAVAILABLE" ||
          error?.code === "PI_UNSUPPORTED"
        ) {
          throw error;
        }
        spawnFailed = true;
      }

      if (!spawnFailed) {
        if (cgroupRootInfo !== null) {
          taskCgroup = createTaskCgroup(cgroupRootInfo, basename(task.cwd));
          options.onCgroup?.(taskCgroup);
        }
        await new Promise((resolve) => {
          function finish() {
            if (finished) return;
            finished = true;
            resolve();
          }

          try {
            const gated = taskCgroup !== null;
            child = spawn(
              gated ? process.execPath : invocation.command,
              gated ? ["--input-type=module", "--eval", CGROUP_GATE_SOURCE] : invocation.args,
              {
                cwd: task.cwd,
                env: gated
                  ? sanitizedControlEnv(process.env)
                  : invocation.env,
                shell: false,
                detached: true,
                stdio: gated
                  ? [stdinText === null ? "ignore" : "pipe", "pipe", "pipe", "pipe", "pipe"]
                  : [stdinText === null ? "ignore" : "pipe", "pipe", "pipe"],
              },
            );
          } catch {
            spawnFailed = true;
            finish();
            return;
          }

          if (taskCgroup !== null) {
            let status = "";
            let gateReady = false;
            child.stdio[3].on("error", () => {});
            child.stdio[4].on("error", () => {});
            child.stdio[4].setEncoding("utf8");
            child.stdio[4].on("data", (chunk) => {
              status += chunk;
              if (status.includes("CGROUP_ERROR\n")) {
                if (!stopped && !terminationRequested) {
                  cgroupFailure = codedError(
                    "CGROUP_UNAVAILABLE",
                    "cgroup gate verification failed",
                  );
                }
                return;
              }
              if (status.includes("SPAWN_ERROR\n")) {
                spawnFailed = true;
                return;
              }
              if (status.includes("SPAWNED\n")) {
                gateSpawned = true;
                return;
              }
              if (gateReleased || !status.includes("READY\n")) return;
              gateReady = true;
              if (stopped || terminationRequested) {
                try {
                  child.stdio[3].destroy();
                } catch {}
                return;
              }
              gateReleased = true;
              try {
                enrollProcessInCgroup(taskCgroup, child.pid);
                child.stdio[3].end(
                  `GO\n${JSON.stringify({
                    command: invocation.command,
                    args: invocation.args,
                    cwd: task.cwd,
                    env: invocation.env,
                    coord: taskCgroup.coord,
                  })}\n`,
                );
              } catch (error) {
                if (!stopped && !terminationRequested) {
                  cgroupFailure =
                    error?.code === "CGROUP_UNAVAILABLE"
                      ? error
                      : codedError("CGROUP_UNAVAILABLE", error?.message ?? "cgroup migration failed");
                }
                try {
                  child.stdio[3].destroy();
                } catch {}
                void requestTermination();
              }
            });
            child.stdio[4].once("end", () => {
              if (stopped || terminationRequested || gateSpawned || spawnFailed || cgroupFailure !== null) {
                return;
              }
              if (!gateReleased) {
                cgroupFailure = codedError(
                  "CGROUP_UNAVAILABLE",
                  gateReady
                    ? "cgroup gate exited before release"
                    : "cgroup gate exited before ready",
                );
              } else {
                spawnFailed = true;
              }
            });
          } else if (process.platform === "linux") {
            try { childIdentity = readProcessIdentity(child.pid); }
            catch { childIdentityInspectionFailed = true; }
          }
          armTimeout();
          try {
            options.onControl?.(workerControl);
          } catch {
            spawnFailed = true;
            void requestTermination();
          }

          child.stdout.on("data", (chunk) => {
            if (logFd !== null) writeSync(logFd, chunk);
            if (isCommand) appendStdout(chunk);
            else reader.push(chunk);
          });
          child.stderr.on("data", (chunk) => appendStderr(stderrDecoder.write(chunk)));
          child.once("error", () => {
            spawnFailed = true;
            finish();
          });
          child.once("close", (code, signal) => {
            exitCode = code;
            closeSignal = signal;
            finish();
          });
          if (stdinText !== null) {
            child.stdin.on("error", (error) => {
              if (error?.code !== "EPIPE" && error?.code !== "ERR_STREAM_DESTROYED") {
                appendStderr(String(error?.message ?? "stdin write failed"));
              }
            });
            child.stdin.end(stdinText, "utf8");
          }
          if (options.signal?.aborted) abortHandler();
        });
        if (cgroupFailure !== null && !stopped) {
          throw cgroupFailure;
        }
      }
    }
  } finally {
    if (terminationRequested) signalTerminationTrees("SIGKILL");
    if (terminationPromise !== null) {
      try {
        await terminationPromise;
      } catch {}
    }
    try {
      await serializeControl(async () => {
        if (frozenHandle !== null) {
          try {
            if (frozenHandle.kind === "cgroup") {
              await unfreezeTaskCgroup(frozenHandle);
            } else {
              resumeProcessTree(frozenHandle);
            }
          } catch {} finally {
            frozenHandle = null;
          }
        }
        if (rollbackHandle !== null) {
          try {
            if (rollbackHandle.kind === "cgroup") {
              await unfreezeTaskCgroup(rollbackHandle);
            } else {
              resumeProcessTree(rollbackHandle);
            }
          } catch {} finally {
            rollbackHandle = null;
          }
        }
      });
    } catch {}
    if (terminationRequested) signalTerminationTrees("SIGKILL");
    if (taskCgroup !== null) {
      try {
        await unfreezeTaskCgroup(taskCgroup);
      } catch {}
      try {
        await removeTaskCgroup(taskCgroup);
      } catch {}
      try {
        options.onCgroup?.(null);
      } catch {}
    }
    try {
      options.onControl?.(null);
    } catch {}
    if (timeoutTimer !== null) clearTimeout(timeoutTimer);
    if (killTimer !== null) clearTimeout(killTimer);
    process.removeListener("SIGINT", hostSignal);
    process.removeListener("SIGTERM", hostSignal);
    options.signal?.removeEventListener("abort", abortHandler);
    if (isCommand) stdout = decodeStdout();
    appendStderr(stderrDecoder.end());
    if (logFd !== null) closeSync(logFd);
  }

  if (isCommand) {
    let reason = null;
    if (stopped) reason = "stopped";
    else if (timedOut) reason = "timeout";
    else if (spawnFailed) reason = "spawn_failed";
    else if (exitCode !== 0 || closeSignal !== null) reason = "exit_nonzero";
    else if (isAgentCommand && stdout.trim().length === 0) reason = "empty_output";
    return {
      ok: reason === null,
      reason,
      text: stdout,
      stdoutBytes,
      stdoutTruncated: stdoutBytes > MAX_COMMAND_STDOUT_BYTES,
      stderr,
      exitCode,
      signal: closeSignal,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      model: null,
      usage: zeroUsage(),
      turns: 0,
    };
  }

  const events = reader.end();
  const actualModel =
    events.provider && events.model ? `${events.provider}/${events.model}` : null;
  let reason = null;
  if (stopped) reason = "stopped";
  else if (timedOut) reason = "timeout";
  else if (spawnFailed) reason = "spawn_failed";
  else if (exitCode !== 0 || closeSignal !== null) reason = "exit_nonzero";
  else if (events.malformedLines !== 0) reason = "malformed_output";
  else if (!events.settled) reason = "not_settled";
  else if (events.aborted) reason = "aborted";
  else if (events.stopReason !== "stop") reason = "model_error";
  else if (actualModel !== task.model) reason = "wrong_model";
  else if (events.text.trim().length === 0) reason = "empty_output";

  return {
    ok: reason === null,
    reason,
    text: events.text,
    stderr,
    exitCode,
    signal: closeSignal,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    model: actualModel,
    usage: events.usage,
    turns: events.turns,
  };
}
