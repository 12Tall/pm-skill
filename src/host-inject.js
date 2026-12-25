import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { isCodexPmpCommand, mergeCodexHooks, pmpSubmitCommand } from "./pmp-hosts.js";

export const HOST_NAMES = Object.freeze(["claude-code", "codex", "antigravity", "pi"]);
const HOST_SET = new Set(HOST_NAMES);
const MANIFEST_FORMAT = 1;

function problem(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function statOrNull(path) {
  try { return await lstat(path); } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
}

function samePath(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function within(home, target) {
  const value = relative(home, target);
  return value === "" || (!isAbsolute(value) && value !== ".." && !value.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`));
}

async function assertSafeParents(home, target) {
  if (!within(home, target)) throw problem("UNSAFE_PATH", `路径不在指定 HOME 内：${target}`);
  const rel = relative(home, target);
  let cursor = home;
  for (const segment of rel.split(/[\\/]/u).filter(Boolean)) {
    cursor = join(cursor, segment);
    const stat = await statOrNull(cursor);
    if (stat === null) return;
    if (stat.isSymbolicLink()) throw problem("UNSAFE_PATH", `父目录不能是符号链接：${cursor}`);
    if (!stat.isDirectory()) throw problem("UNSAFE_PATH", `父路径不是目录：${cursor}`);
  }
}

async function atomicWrite(path, bytes, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, mode);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    await chmod(temporary, mode);
    await rename(temporary, path);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
  }
}

async function readJson(path, fallback = null) {
  const stat = await statOrNull(path);
  if (stat === null) return fallback;
  if (!stat.isFile() || stat.isSymbolicLink()) throw problem("INVALID_STATE", `不是普通 JSON 文件：${path}`);
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch { throw problem("INVALID_STATE", `JSON 无效：${path}`); }
}

function manifestPath(home) {
  return join(home, ".pm-skill", "hosts.json");
}

async function loadManifest(home) {
  const value = await readJson(manifestPath(home), { format: MANIFEST_FORMAT, hosts: {} });
  if (value?.format !== MANIFEST_FORMAT || value.hosts === null || typeof value.hosts !== "object" || Array.isArray(value.hosts)) {
    throw problem("INVALID_STATE", `受管清单无效：${manifestPath(home)}`);
  }
  return value;
}

async function saveManifest(home, manifest) {
  await assertSafeParents(home, dirname(manifestPath(home)));
  await atomicWrite(manifestPath(home), jsonBytes(manifest));
}

function selected(only) {
  if (only === undefined || only === null || only.length === 0) return [...HOST_NAMES];
  const values = Array.isArray(only) ? only : String(only).split(",");
  const unique = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  if (unique.length === 0 || unique.some((host) => !HOST_SET.has(host))) {
    throw problem("INVALID_ARGUMENT", `--only 允许值：${HOST_NAMES.join(",")}`);
  }
  return HOST_NAMES.filter((host) => unique.includes(host));
}

function executableNames(name, env) {
  if (process.platform !== "win32") return [name];
  if (extname(name)) return [name];
  const extensions = String(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  return [name, ...extensions.map((extension) => `${name}${extension.toLowerCase()}`), ...extensions.map((extension) => `${name}${extension.toUpperCase()}`)];
}

async function findExecutable(name, env) {
  for (const directory of String(env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const candidate of executableNames(name, env)) {
      const path = join(directory, candidate);
      // 命令常以链接安装，须跟随到真实文件。
      const target = await stat(path).catch(() => null);
      if (target?.isFile()) return path;
    }
  }
  return null;
}

const DEFINITIONS = {
  "claude-code": { command: "claude", config: [".claude"] },
  codex: { command: "codex", config: [".codex"] },
  antigravity: { command: "agy", config: [".gemini", "config"] },
  pi: { command: "pi", config: [".pi", "agent"] },
};

async function detection(home, host, env) {
  const definition = DEFINITIONS[host];
  const command = await findExecutable(definition.command, env);
  const config = join(home, ...definition.config);
  const configStat = await statOrNull(config);
  return { detected: Boolean(command || configStat?.isDirectory()), command, config };
}

function hostPaths(home, skill, host) {
  if (host === "claude-code") return {
    links: [
      [join(home, ".claude", "skills", "pm-skill"), skill],
      [join(home, ".claude", "skills", "pmp"), join(skill, "hosts", "claude-code", "pmp")],
    ], files: [],
  };
  if (host === "codex") return {
    links: [
      [join(home, ".codex", "skills", "pm-skill"), skill],
      [join(home, ".codex", "skills", "pmp"), join(skill, "hosts", "pmp")],
    ], files: [join(home, ".codex", "hooks.json")],
  };
  if (host === "antigravity") return {
    links: [
      [join(home, ".gemini", "config", "skills", "pm-skill"), skill],
      [join(home, ".gemini", "config", "skills", "pmp"), join(skill, "hosts", "pmp")],
    ], files: [
      join(home, ".gemini", "config", "plugins", "pmp", "plugin.json"),
      join(home, ".gemini", "config", "plugins", "pmp", "hooks.json"),
    ],
  };
  return { links: [], files: [join(home, ".pi", "agent", "settings.json")] };
}

async function linkTarget(path) {
  const stat = await statOrNull(path);
  if (!stat?.isSymbolicLink()) return null;
  return resolve(dirname(path), await readlink(path));
}

function ownedEntry(manifest, host, path) {
  return (manifest.hosts[host]?.items ?? []).find((item) => samePath(item.path, path));
}

function managedCodexCommands(value) {
  const groups = value?.hooks?.UserPromptSubmit;
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((group) => Array.isArray(group?.hooks) ? group.hooks : [])
    .map((hook) => hook?.command).filter(isCodexPmpCommand);
}

function hasPiPackage(value, settingsDir, skill) {
  return Array.isArray(value?.packages) && value.packages.some((entry) => {
    const source = packageSource(entry);
    return source !== null && samePath(isAbsolute(source) ? source : resolve(settingsDir, source), skill);
  });
}

async function unchangedOwned(entry) {
  if (!entry) return false;
  // 宿主和用户会改写这两个共享文件，只核对本工具自己的那一项。
  if (entry.type === "codex-hook") return managedCodexCommands(await readJson(entry.path, {})).includes(entry.command);
  if (entry.type === "pi-package") return hasPiPackage(await readJson(entry.path, {}), dirname(entry.path), entry.source);
  const stat = await statOrNull(entry.path);
  if (entry.type === "link") return stat?.isSymbolicLink() && samePath(await linkTarget(entry.path), entry.target);
  if (entry.type === "file") return stat?.isFile() && !stat.isSymbolicLink() && sha256(await readFile(entry.path)) === entry.sha256;
  return false;
}

async function packageIsSkill(path) {
  try {
    const value = JSON.parse(await readFile(join(path, "package.json"), "utf8"));
    return value?.name === "pm-skill";
  } catch { return false; }
}

async function migratable(path, kind) {
  const stat = await statOrNull(path);
  if (stat === null) return false;
  if (kind === "pm-skill") {
    if (stat.isSymbolicLink()) {
      const pointed = await linkTarget(path);
      return pointed !== null && await packageIsSkill(pointed);
    }
    return stat.isDirectory() && !stat.isSymbolicLink() && await packageIsSkill(path) && !(await statOrNull(join(path, ".pm")));
  }
  if (kind === "pmp" && stat.isSymbolicLink()) {
    const pointed = await linkTarget(path);
    const match = /^(.*)[\\/]hosts[\\/](?:claude-code[\\/])?pmp$/u.exec(pointed ?? "");
    if (!match) return false;
    if (await packageIsSkill(match[1])) return true;
    // 原技能目录已不存在时，只认标准目录名的悬空链接。
    return await statOrNull(match[1]) === null && /[\\/]pm-skill$/u.test(match[1]);
  }
  return false;
}

function backupRoot(home, host) {
  const stamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  return join(home, ".pm-skill", "backup", stamp, host);
}

function legacyRecords(home, host, pmTarget) {
  const rows = [`${pmTarget}.pmp.json`];
  if (host === "claude-code") rows.push(
    join(home, ".claude", ".pm-skill-global", "claude-code.json"),
    join(home, ".claude", ".pm-skill-global", "claude-code.json.pmp"),
  );
  if (host === "codex") rows.push(
    join(home, ".codex", ".pm-skill-global", "codex.json"),
    join(home, ".codex", ".pm-skill-global", "codex.json.pmp"),
  );
  return rows;
}

async function moveWithUndo(source, destination, undo) {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  try { await rename(source, destination); }
  catch (error) {
    if (await statOrNull(destination)) await rename(destination, source).catch(() => {});
    throw error;
  }
  undo.push(async () => rename(destination, source));
}

async function writeWithUndo(path, bytes, mode, undo) {
  const stat = await statOrNull(path);
  const before = stat?.isFile() && !stat.isSymbolicLink() ? await readFile(path) : null;
  const beforeMode = stat?.mode & 0o777;
  await atomicWrite(path, bytes, mode);
  undo.push(async () => {
    if (before === null) await rm(path, { force: true });
    else await atomicWrite(path, before, beforeMode);
  });
}

async function createLink(path, target, undo) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await symlink(target, path, process.platform === "win32" ? "junction" : "dir");
  undo.push(async () => rm(path, { force: true }));
}

function result(host, detected, status, actions = [], notices = []) {
  return { host, detected, status, actions, notices };
}

function antigravityFiles(skill) {
  return {
    plugin: {
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: "pmp",
      version: "1.0.0",
      description: "不经过主模型的旁路需求录入钩子",
    },
    hooks: {
      $schema: "https://agent-plugins.org/schemas/1.1.0/hooks.schema.json",
      hooks: { UserPromptSubmit: [{ command: "node", args: [join(skill, "src", "pmp-submit.js"), "--host", "antigravity"] }] },
    },
  };
}

async function planFile(host, path, skill, manifest, mode) {
  const owned = ownedEntry(manifest, host, path);
  const stat = await statOrNull(path);
  let desired;
  if (host === "codex") {
    if (process.platform === "win32") return { skip: true, notice: "Windows 上跳过 Codex 提交钩子；技能链接仍会注入。" };
    const current = stat === null ? {} : await readJson(path);
    const command = pmpSubmitCommand({
      node: process.execPath, script: join(skill, "src", "pmp-submit.js"), host: "codex",
    });
    const existing = managedCodexCommands(current);
    if (existing.length === 1 && existing[0] === command) return { path, command, status: "same" };
    desired = jsonBytes(mergeCodexHooks(current, command));
    if (stat !== null && (!stat.isFile() || stat.isSymbolicLink())) return { conflict: true, path };
    return { path, command, desired, mode, status: stat === null ? "create" : "update" };
  } else {
    const generated = antigravityFiles(skill);
    desired = jsonBytes(path.endsWith("plugin.json") ? generated.plugin : generated.hooks);
  }
  if (stat === null) return { path, desired, mode, status: "create" };
  if (!stat.isFile() || stat.isSymbolicLink()) return { conflict: true, path };
  const current = await readFile(path);
  if (current.equals(desired)) return { path, desired, mode, status: "same" };
  if (await unchangedOwned(owned)) return { path, desired, mode, status: "update" };
  return { conflict: true, path };
}

async function planLinks(home, host, skill, manifest, migrate) {
  const plans = [];
  const notices = [];
  for (const [path, target] of hostPaths(home, skill, host).links) {
    await assertSafeParents(home, dirname(path));
    const stat = await statOrNull(path);
    const owned = ownedEntry(manifest, host, path);
    if (stat === null) plans.push({ path, target, status: "create" });
    else if (stat.isSymbolicLink() && samePath(await linkTarget(path), target)) plans.push({ path, target, status: "same" });
    else if (await unchangedOwned(owned)) plans.push({ path, target, status: "replace" });
    else {
      const kind = path.endsWith("pm-skill") ? "pm-skill" : "pmp";
      if (migrate && await migratable(path, kind)) plans.push({ path, target, status: "migrate" });
      else {
        notices.push(`冲突：${path} 已有非受管内容；确认它属于 pm-skill 后可使用 --migrate。`);
        return { conflict: true, plans: [], notices };
      }
    }
  }
  return { conflict: false, plans, notices };
}

async function injectLinkedHost({ home, skill, host, migrate, dryRun, manifest }) {
  const paths = hostPaths(home, skill, host);
  const linkPlan = await planLinks(home, host, skill, manifest, migrate);
  if (linkPlan.conflict) return result(host, true, "conflict", [], linkPlan.notices);
  const filePlans = [];
  const notices = [...linkPlan.notices];
  for (const path of paths.files) {
    await assertSafeParents(home, dirname(path));
    const plan = await planFile(host, path, skill, manifest, 0o600);
    if (plan.notice) notices.push(plan.notice);
    if (plan.conflict) {
      notices.push(`冲突：${path} 已被修改，未写入该宿主的任何项目。`);
      return result(host, true, "conflict", [], notices);
    }
    if (!plan.skip) filePlans.push(plan);
  }
  if (host === "codex" && process.platform !== "win32") notices.push("请在 Codex 的 /hooks 中信任 pmp 提交钩子。");
  const changes = [...linkPlan.plans, ...filePlans].filter((plan) => plan.status !== "same");
  const actions = changes.map((plan) => `${plan.status}:${plan.path}`);
  if (dryRun) return result(host, true, "planned", actions, notices);
  const items = [
    ...linkPlan.plans.map(({ path, target }) => ({ type: "link", path, target })),
    ...filePlans.map(({ path, desired, command }) => host === "codex"
      ? { type: "codex-hook", path, command }
      : { type: "file", path, sha256: sha256(desired) }),
  ];
  if (changes.length === 0) {
    // 用户已手工接好或清单过时时补登，之后才能查看与撤销。
    const recorded = manifest.hosts[host];
    if (!isDeepStrictEqual(recorded?.items, items) || recorded.skill !== skill) {
      manifest.hosts[host] = { skill, items, backups: recorded?.backups ?? [] };
      await saveManifest(home, manifest);
    }
    return result(host, true, "unchanged", [], notices);
  }

  const previousRecord = manifest.hosts[host];
  const undo = [];
  const backups = [];
  try {
    const root = backupRoot(home, host);
    await assertSafeParents(home, root);
    if (linkPlan.plans.some(({ status }) => status === "migrate")) {
      const pmTarget = paths.links[0][0];
      let recordIndex = 0;
      for (const recordPath of legacyRecords(home, host, pmTarget)) {
        await assertSafeParents(home, dirname(recordPath));
        const recordStat = await statOrNull(recordPath);
        if (recordStat === null) continue;
        if (!recordStat.isFile() || recordStat.isSymbolicLink()) {
          throw new Error(`旧管理记录不是普通文件：${recordPath}`);
        }
        const destination = join(root, "records", `${recordIndex}-${recordPath.split(/[\\/]/u).at(-1)}`);
        recordIndex += 1;
        await moveWithUndo(recordPath, destination, undo);
        backups.push(destination);
      }
    }
    for (const plan of linkPlan.plans) {
      if (plan.status === "migrate") {
        const destination = join(root, plan.path.endsWith("pm-skill") ? "pm-skill" : "pmp");
        await moveWithUndo(plan.path, destination, undo);
        backups.push(destination);
      } else if (plan.status === "replace") {
        const oldTarget = await linkTarget(plan.path);
        await rm(plan.path, { force: true });
        undo.push(async () => symlink(oldTarget, plan.path, process.platform === "win32" ? "junction" : "dir"));
      }
      if (plan.status !== "same") await createLink(plan.path, plan.target, undo);
    }
    for (const plan of filePlans) {
      if (plan.status !== "same") await writeWithUndo(plan.path, plan.desired, plan.mode, undo);
    }
    manifest.hosts[host] = { skill, items, backups: [...(previousRecord?.backups ?? []), ...backups] };
    await saveManifest(home, manifest);
    return result(host, true, "injected", actions, notices);
  } catch (error) {
    if (previousRecord) manifest.hosts[host] = previousRecord;
    else delete manifest.hosts[host];
    for (const revert of undo.reverse()) await revert().catch(() => {});
    notices.push(`注入失败：${error?.message ?? String(error)}`);
    return result(host, true, "failed", actions, notices);
  }
}

function packageSource(entry) {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object" && typeof entry.source === "string") return entry.source;
  return null;
}

async function sourceIsPmSkill(source, settingsDir) {
  if (typeof source !== "string") return false;
  if (/12Tall[\\/]pm-skill/iu.test(source)) return true;
  const path = isAbsolute(source) ? source : resolve(settingsDir, source);
  return await packageIsSkill(path);
}

async function run(command, args, env) {
  const useCmd = process.platform === "win32" && /\.(?:cmd|bat)$/iu.test(command);
  const executable = useCmd ? (env.ComSpec ?? env.COMSPEC ?? "cmd.exe") : command;
  // cmd.exe 会解释这些字符，无法可靠转义时宁可拒绝；/s 会去掉最外层引号。
  if (useCmd && [command, ...args].some((value) => /["%&|<>^!\r\n]/u.test(value))) {
    throw problem("UNSAFE_ARGUMENT", "路径或来源含 cmd.exe 特殊字符，无法安全调用 pi");
  }
  const commandArgs = useCmd
    ? ["/d", "/s", "/c", `"${[command, ...args].map((value) => `"${value}"`).join(" ")}"`]
    : args;
  return await new Promise((resolveResult, reject) => {
    const child = spawn(executable, commandArgs, {
      env, shell: false, windowsHide: true, windowsVerbatimArguments: useCmd, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), 30_000);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => { clearTimeout(timer); resolveResult({ code, stdout, stderr }); });
  });
}

async function injectPi({ home, skill, migrate, dryRun, manifest, command, env }) {
  const settings = join(home, ".pi", "agent", "settings.json");
  await assertSafeParents(home, dirname(settings));
  const current = await readJson(settings, {});
  const packages = Array.isArray(current.packages) ? current.packages : [];
  const settingsDir = dirname(settings);
  const record = { skill, items: [{ type: "pi-package", path: settings, source: skill }], backups: [] };
  if (hasPiPackage(current, settingsDir, skill)) {
    if (!manifest.hosts.pi && !dryRun) {
      manifest.hosts.pi = record;
      await saveManifest(home, manifest);
    }
    return result("pi", true, "unchanged");
  }
  const old = [];
  for (const entry of packages) {
    const source = packageSource(entry);
    if (await sourceIsPmSkill(source, settingsDir)) old.push(source);
  }
  if (old.length > 0 && !migrate) {
    return result("pi", true, "conflict", [], [`发现其它来源的 pm-skill：${old.join(", ")}；可使用 --migrate。`]);
  }
  const actions = [`pi install ${skill}`, ...old.map((source) => `pi remove ${source}`)];
  if (dryRun) return result("pi", true, "planned", actions);
  const before = await statOrNull(settings) ? await readFile(settings) : null;
  try {
    const installed = await run(command, ["install", skill], env);
    if (installed.code !== 0) throw new Error(installed.stderr.trim() || "pi install 失败");
    for (const source of old) {
      const removed = await run(command, ["remove", source], env);
      if (removed.code !== 0) throw new Error(removed.stderr.trim() || `pi remove 失败：${source}`);
    }
    if (!hasPiPackage(await readJson(settings, {}), settingsDir, skill)) throw new Error("pi 未登记新的技能来源");
    manifest.hosts.pi = record;
    await saveManifest(home, manifest);
    return result("pi", true, "injected", actions);
  } catch (error) {
    if (before === null) await rm(settings, { force: true }).catch(() => {});
    else await atomicWrite(settings, before).catch(() => {});
    return result("pi", true, "failed", actions, [`注入失败：${error?.message ?? String(error)}`]);
  }
}

async function validateOptions(options) {
  const home = resolve(options.home);
  const skill = resolve(options.skill);
  if (!await packageIsSkill(skill)) throw problem("INVALID_SKILL", `${skill} 不是 pm-skill`);
  const homeStat = await statOrNull(home);
  if (!homeStat?.isDirectory() || homeStat.isSymbolicLink()) throw problem("INVALID_ARGUMENT", `HOME 必须是真实目录：${home}`);
  const env = { ...(options.env ?? process.env) };
  // 指定其他 HOME 时，子进程也必须写到那里，不能落到真实用户目录。
  if (!samePath(home, homedir())) {
    Object.assign(env, { HOME: home, USERPROFILE: home });
    delete env.PI_CODING_AGENT_DIR;
  }
  if (process.platform === "win32" && env.PATH === undefined) env.PATH = env.Path;
  return { ...options, home, skill, only: selected(options.only), env };
}

export async function injectHosts(options = {}) {
  const value = await validateOptions(options);
  const manifest = await loadManifest(value.home);
  const results = [];
  for (const host of value.only) {
    const found = await detection(value.home, host, value.env);
    if (!found.detected) { results.push(result(host, false, "not-detected")); continue; }
    if (host === "pi" && !found.command) { results.push(result(host, true, "cli-missing")); continue; }
    try {
      if (host === "pi") results.push(await injectPi({ ...value, manifest, command: found.command }));
      else results.push(await injectLinkedHost({ ...value, host, manifest }));
    } catch (error) {
      results.push(result(host, true, "failed", [], [`未写入：${error?.message ?? String(error)}`]));
    }
  }
  return results;
}

async function inspectHost({ home, skill, host, manifest, env }) {
  const found = await detection(home, host, env);
  if (!found.detected) return result(host, false, "not-detected");
  if (host === "pi" && !found.command) return result(host, true, "cli-missing");
  const record = manifest.hosts[host];
  if (!record) return result(host, true, "not-injected", [], ["已检测到，尚未接入；运行 setup.js install 或 update。"]);
  for (const item of record.items ?? []) {
    if (!await unchangedOwned(item).catch(() => false)) return result(host, true, "conflict", [], [`受管项目已变化：${item.path}`]);
  }
  return result(host, true, "unchanged", [], (record.backups ?? []).map((path) => `备份保留：${path}`));
}

export async function hostStatus(options = {}) {
  const value = await validateOptions(options);
  const manifest = await loadManifest(value.home);
  const results = [];
  for (const host of value.only) results.push(await inspectHost({ ...value, host, manifest }));
  return results;
}

async function ejectOne({ home, skill, host, dryRun, manifest, env }) {
  const record = manifest.hosts[host];
  if (!record) return result(host, true, "unchanged");
  const actions = [];
  const notices = (record.backups ?? []).map((path) => `备份保留：${path}`);
  for (const item of record.items ?? []) {
    if (!await unchangedOwned(item).catch(() => false)) {
      notices.push(`受管项目已变化，未移除：${item.path}`);
      return result(host, true, "conflict", [], notices);
    }
    actions.push(`remove:${item.path}`);
  }
  try {
    for (const item of record.items ?? []) await assertSafeParents(home, dirname(item.path));
  } catch (error) {
    notices.push(`未撤销：${error.message}`);
    return result(host, true, "failed", [], notices);
  }
  if (dryRun) return result(host, true, "planned", actions, notices);
  const undo = [];
  try {
    for (const item of record.items ?? []) {
      if (item.type === "codex-hook") {
        const before = await readFile(item.path);
        const current = JSON.parse(before.toString("utf8"));
        const desired = jsonBytes(mergeCodexHooks(current, item.command, { remove: true }));
        await writeWithUndo(item.path, desired, 0o600, undo);
      } else if (item.type === "pi-package") {
        const command = await findExecutable("pi", env);
        if (!command) return result(host, true, "cli-missing", [], notices);
        const before = await readFile(item.path);
        const mode = (await stat(item.path)).mode & 0o777;
        undo.push(async () => atomicWrite(item.path, before, mode));
        const removed = await run(command, ["remove", skill], env);
        if (removed.code !== 0) throw new Error(removed.stderr.trim() || "pi remove 失败");
        if (await unchangedOwned(item)) throw new Error("pi 仍登记着本技能");
      } else {
        const itemStat = await statOrNull(item.path);
        if (item.type === "link") {
          const target = await linkTarget(item.path);
          await rm(item.path, { force: true });
          undo.push(async () => symlink(target, item.path, process.platform === "win32" ? "junction" : "dir"));
        } else if (itemStat) {
          const bytes = await readFile(item.path);
          await rm(item.path, { force: true });
          undo.push(async () => atomicWrite(item.path, bytes, itemStat.mode & 0o777));
        }
      }
    }
    delete manifest.hosts[host];
    try { await saveManifest(home, manifest); }
    catch (error) { manifest.hosts[host] = record; throw error; }
    return result(host, true, "ejected", actions, notices);
  } catch (error) {
    for (const revert of undo.reverse()) await revert().catch(() => {});
    notices.push(`撤销失败：${error?.message ?? String(error)}`);
    return result(host, true, "failed", actions, notices);
  }
}

export async function ejectHosts(options = {}) {
  const value = await validateOptions(options);
  const manifest = await loadManifest(value.home);
  const results = [];
  for (const host of value.only) {
    const found = await detection(value.home, host, value.env);
    if (!found.detected && !manifest.hosts[host]) { results.push(result(host, false, "not-detected")); continue; }
    results.push(await ejectOne({ ...value, host, manifest }));
  }
  return results;
}
