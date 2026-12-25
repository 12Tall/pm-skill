#!/usr/bin/env node

(async () => {
const { spawnSync } = await import("node:child_process");
const { randomUUID } = await import("node:crypto");
const { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } = await import("node:fs");
const { homedir } = await import("node:os");
const { delimiter, dirname, extname, join, resolve } = await import("node:path");

const DEFAULT_SOURCE = "https://github.com/12Tall/pm-skill";
const HOSTS = ["claude-code", "codex", "antigravity", "pi"];

class SetupError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function fail(code, message) { throw new SetupError(code, message); }

function help() {
  return {
    usage: "node setup.js <install|update|status|uninstall> [options]",
    commands: {
      install: "install [--ref REF] [--from REPO] [--home DIR] [--only HOST[,HOST]] [--migrate] [--dry-run]",
      update: "update [--ref REF] [--from REPO] [--home DIR] [--only HOST[,HOST]] [--migrate] [--dry-run]",
      status: "status [--home DIR] [--only HOST[,HOST]]",
      uninstall: "uninstall [--home DIR] [--only HOST[,HOST]] [--dry-run]",
    },
  };
}

function optionValue(argv, index, token) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--") || value.includes("\0")) fail("INVALID_ARGUMENT", `${token} 缺少有效值`);
  return value;
}

function parse(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  const command = argv[0];
  if (!["install", "update", "status", "uninstall"].includes(command)) fail("INVALID_ARGUMENT", "命令必须是 install、update、status 或 uninstall");
  const options = { command, home: homedir(), from: null, migrate: false, dryRun: false };
  const seen = new Set();
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (!["--ref", "--from", "--home", "--only", "--migrate", "--dry-run"].includes(token)) fail("INVALID_ARGUMENT", `未知参数：${token}`);
    if (seen.has(token)) fail("INVALID_ARGUMENT", `参数重复：${token}`);
    seen.add(token);
    if (token === "--migrate" || token === "--dry-run") {
      options[token === "--migrate" ? "migrate" : "dryRun"] = true;
      continue;
    }
    options[token.slice(2)] = optionValue(argv, index, token);
    index += 1;
  }
  if (options.ref?.startsWith("-") || options.from?.startsWith("-")) fail("INVALID_ARGUMENT", "ref/from 不能以 - 开头");
  if (options.only) {
    const values = [...new Set(options.only.split(",").map((value) => value.trim()).filter(Boolean))];
    if (values.length === 0 || values.some((host) => !HOSTS.includes(host))) fail("INVALID_ARGUMENT", `--only 允许值：${HOSTS.join(",")}`);
    options.only = values.join(",");
  }
  if (["status", "uninstall"].includes(command) && seen.has("--ref")) fail("INVALID_ARGUMENT", `${command} 不接受 --ref`);
  if (["status", "uninstall"].includes(command) && seen.has("--from")) fail("INVALID_ARGUMENT", `${command} 不接受 --from`);
  if (command !== "install" && command !== "update" && options.migrate) fail("INVALID_ARGUMENT", "--migrate 仅用于安装或更新");
  if (command === "status" && options.dryRun) fail("INVALID_ARGUMENT", "status 本身只读");
  options.home = resolve(options.home);
  options.app = join(options.home, ".pm-skill", "app");
  return { help: false, options };
}

function git(args, { cwd, allow = false } = {}) {
  const result = spawnSync("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -oBatchMode=yes" },
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error?.code === "ETIMEDOUT" || result.signal) fail("GIT_TIMEOUT", "git 操作超时");
  if (result.error) fail("GIT_MISSING", result.error.message);
  if (!allow && result.status !== 0) fail("GIT_ERROR", result.stderr.trim() || "git 执行失败");
  return result;
}

function isDirectory(path) {
  try { return lstatSync(path).isDirectory(); } catch { return false; }
}

function normalizeSource(value) {
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(value) || /^[^/\\]+@[^:]+:/u.test(value)) return value.replace(/\/$/u, "").replace(/\.git$/u, "");
  return resolve(value);
}

function managedApp(app) {
  if (!isDirectory(app) || !isDirectory(join(app, ".git"))) fail("NOT_INSTALLED", `受管 app 不存在：${app}`);
  let manifest;
  try { manifest = JSON.parse(readFileSync(join(app, "package.json"), "utf8")); }
  catch { fail("INVALID_SKILL", `无法读取 ${app}/package.json`); }
  if (manifest?.name !== "pm-skill") fail("INVALID_SKILL", `${app} 不是 pm-skill`);
  return manifest;
}

function dirty(app, { ignored = false } = {}) {
  return git(["status", "--porcelain", "--untracked-files=all", ...(ignored ? ["--ignored"] : [])], { cwd: app }).stdout.trim().length > 0;
}

function commit(app) {
  return git(["rev-parse", "HEAD"], { cwd: app }).stdout.trim();
}

function version(app) {
  try { return JSON.parse(readFileSync(join(app, "package.json"), "utf8")).version ?? null; }
  catch { return null; }
}

function releaseTags(text) {
  const tags = [];
  for (const line of text.split(/\r?\n/u)) {
    const match = /(?:^|refs\/tags\/)v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.exec(line.trim().split(/\s+/u).at(-1) ?? "");
    if (match) tags.push({ tag: `v${match[1]}.${match[2]}.${match[3]}`, parts: match.slice(1).map(Number) });
  }
  tags.sort((a, b) => a.parts[0] - b.parts[0] || a.parts[1] - b.parts[1] || a.parts[2] - b.parts[2]);
  return tags.at(-1)?.tag ?? null;
}

function remoteRef(source) {
  const result = git(["ls-remote", "--tags", "--refs", source]);
  const tag = releaseTags(result.stdout);
  if (!tag) fail("NO_RELEASE_TAG", "来源没有正式 vX.Y.Z 标签");
  return tag;
}

function localRef(app) {
  const result = git(["tag", "--list", "v*.*.*"], { cwd: app });
  const tag = releaseTags(result.stdout);
  if (!tag) fail("NO_RELEASE_TAG", "来源没有正式 vX.Y.Z 标签");
  return tag;
}

function sourceMatches(app, source) {
  const current = git(["remote", "get-url", "origin"], { cwd: app, allow: true });
  return current.status === 0 && normalizeSource(current.stdout.trim()) === normalizeSource(source);
}

function executable(name, env = process.env) {
  const extensions = process.platform === "win32"
    ? ["", ...String(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").map((item) => item.toLowerCase())]
    : [""];
  for (const directory of String(env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const path = join(directory, extname(name) ? name : `${name}${extension}`);
      try { if (statSync(path).isFile()) return true; } catch {}
    }
  }
  return false;
}

function detectedHosts(home, only) {
  const selected = only ? only.split(",") : HOSTS;
  const rows = {
    "claude-code": ["claude", join(home, ".claude")],
    codex: ["codex", join(home, ".codex")],
    antigravity: ["agy", join(home, ".gemini", "config")],
    pi: ["pi", join(home, ".pi", "agent")],
  };
  return selected.map((host) => {
    const found = executable(rows[host][0]) || isDirectory(rows[host][1]);
    return { host, detected: found, status: found ? "pending" : "not-detected", actions: [], notices: [] };
  });
}

function runInjector(app, command, options) {
  const script = join(app, "src", "host-inject-cli.js");
  if (!existsSync(script)) fail("INJECTOR_MISSING", `该版本缺少注入器：${script}`);
  const args = [script, command, "--home", options.home, "--skill", app];
  args.push("--only", options.only ?? HOSTS.join(","));
  if (options.migrate && command === "inject") args.push("--migrate");
  if (options.dryRun && command !== "status") args.push("--dry-run");
  const result = spawnSync(process.execPath, args, {
    encoding: "utf8", shell: false, windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.signal || ![0, 2].includes(result.status)) {
    const message = result.stderr.trim() || result.error?.message || "注入器异常退出";
    fail("INJECTOR_FAILED", message);
  }
  try { return { hosts: JSON.parse(result.stdout).hosts, conflict: result.status === 2 }; }
  catch { fail("INJECTOR_FAILED", "注入器输出不是有效 JSON"); }
}

function resolveRef(app, ref) {
  // 分支须取远端最新提交，不能停在本地旧分支。
  for (const name of [`refs/tags/${ref}`, `refs/remotes/origin/${ref}`, ref]) {
    const result = git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`], { cwd: app, allow: true });
    if (result.status === 0) return result.stdout.trim();
  }
  fail("REF_NOT_FOUND", `找不到 ref：${ref}`);
}

function checkout(app, ref) {
  const target = resolveRef(app, ref);
  // 不用 --force，也不覆盖被忽略的文件：两者都可能是用户内容。
  const result = git(["checkout", "--detach", "--no-overwrite-ignore", target], { cwd: app, allow: true });
  if (result.status !== 0) fail("DIRTY", `无法切换版本，未覆盖已有文件：${result.stderr.trim()}`);
}

function assertRealDirectory(path) {
  let stat;
  try { stat = lstatSync(path); } catch (error) { if (error.code === "ENOENT") return; throw error; }
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail("UNSAFE_PATH", `必须是真实目录：${path}`);
}

function appInfo(app, previousCommit = null) {
  if (!isDirectory(app)) return { path: app, version: null, commit: null, previousCommit };
  return { path: app, version: version(app), commit: commit(app), previousCommit };
}

function injectedHosts(home) {
  try { return Object.keys(JSON.parse(readFileSync(join(home, ".pm-skill", "hosts.json"), "utf8")).hosts ?? {}); }
  catch { return []; }
}

function installNew(options) {
  const source = options.from ?? DEFAULT_SOURCE;
  const ref = options.ref ?? remoteRef(source);
  if (options.dryRun) return { app: { path: options.app, version: ref.replace(/^v/u, ""), commit: ref, previousCommit: null }, hosts: detectedHosts(options.home, options.only), conflict: false };
  mkdirSync(dirname(options.app), { recursive: true });
  const temporary = join(dirname(options.app), `.app-${randomUUID()}.tmp`);
  try {
    git(["clone", "--no-checkout", "--", source, temporary]);
    checkout(temporary, ref);
    managedApp(temporary);
    if (!existsSync(join(temporary, "src", "host-inject-cli.js"))) fail("INJECTOR_MISSING", "目标版本没有 src/host-inject-cli.js");
    renameSync(temporary, options.app);
    try {
      const injected = runInjector(options.app, "inject", options);
      return { app: appInfo(options.app), ...injected };
    } catch (error) {
      // 可能已接入部分宿主，先撤销，避免留下指向空处的链接。
      try { runInjector(options.app, "eject", { ...options, migrate: false }); } catch {}
      if (injectedHosts(options.home).length > 0) throw error;
      rmSync(options.app, { recursive: true, force: true });
      throw error;
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function updateExisting(options) {
  managedApp(options.app);
  if (dirty(options.app)) fail("DIRTY", "受管 app 工作树有改动");
  // 未写 --from 时沿用安装时登记的来源。
  if (options.from && !sourceMatches(options.app, options.from)) fail("SOURCE_MISMATCH", "origin 与 --from 不一致");
  const previousCommit = commit(options.app);
  if (options.dryRun) {
    const ref = options.ref ?? remoteRef(options.from ?? git(["remote", "get-url", "origin"], { cwd: options.app }).stdout.trim());
    return { app: { ...appInfo(options.app, previousCommit), commit: ref }, hosts: detectedHosts(options.home, options.only), conflict: false };
  }
  git(["fetch", "--tags", "--force", "origin"], { cwd: options.app });
  const ref = options.ref ?? localRef(options.app);
  try {
    checkout(options.app, ref);
    managedApp(options.app);
    if (!existsSync(join(options.app, "src", "host-inject-cli.js"))) fail("INJECTOR_MISSING", "目标版本没有 src/host-inject-cli.js");
    const injected = runInjector(options.app, "inject", options);
    return { app: appInfo(options.app, previousCommit), ...injected };
  } catch (error) {
    git(["checkout", "--detach", "--no-overwrite-ignore", previousCommit], { cwd: options.app, allow: true });
    throw error;
  }
}

function execute(options) {
  assertRealDirectory(dirname(options.app));
  assertRealDirectory(options.app);
  if (options.command === "install") return isDirectory(options.app) ? updateExisting(options) : installNew(options);
  if (options.command === "update") return updateExisting(options);
  if (options.command === "status") {
    managedApp(options.app);
    return { app: appInfo(options.app), ...runInjector(options.app, "status", options) };
  }
  managedApp(options.app);
  const before = appInfo(options.app);
  // 被忽略的文件（如 .pm 计划数据）也算用户内容，先查再撤销。
  if (!options.dryRun && dirty(options.app, { ignored: true })) fail("DIRTY", "受管 app 内有改动或额外文件，未做任何改动");
  const ejected = runInjector(options.app, "eject", options);
  const keep = options.dryRun || ejected.conflict || injectedHosts(options.home).length > 0;
  if (!keep) rmSync(options.app, { recursive: true, force: true });
  return {
    app: keep ? before : { ...before, version: null, commit: null },
    ...ejected,
  };
}

function main() {
  try {
    const parsed = parse(process.argv.slice(2));
    if (parsed.help) { process.stdout.write(`${JSON.stringify(help())}\n`); return; }
    const output = execute(parsed.options);
    process.stdout.write(`${JSON.stringify({ command: parsed.options.command, app: output.app, hosts: output.hosts, dryRun: parsed.options.dryRun })}\n`);
    if (output.conflict) process.exitCode = 2;
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ error: { code: error?.code ?? "INTERNAL_ERROR", message: error?.message ?? String(error) } })}\n`);
    process.exitCode = 1;
  }
}

main();
})().catch((error) => {
  process.stderr.write(`${JSON.stringify({ error: { code: "INTERNAL_ERROR", message: error?.message ?? String(error) } })}\n`);
  process.exitCode = 1;
});
