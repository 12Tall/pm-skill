import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, posix, resolve } from "node:path";

import { planAffectedTests } from "./affected-tests.js";

const PLATFORMS = new Set(["linux", "windows", "macos", "android"]);
const CONFIG_KEYS = new Set(["testPattern", "orchestration", "journeys", "alwaysRun"]);

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  throw error;
}

// git输出的路径总以“/”分隔；POSIX上反斜杠是文件名字符，不能当分隔符替换。
function gitPath(value) {
  return value.startsWith("./") ? value.slice(2) : value;
}

function normalizePath(value) {
  const normalized = posix.normalize(value.split("\\").join("/"));
  return normalized.startsWith("./") ? normalized.slice(2) : normalized;
}

function runGit(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], {
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
    shell: false,
    windowsHide: true,
  });
  if (result.error) throw new Error(`无法运行 git：${result.error.message}`);
  if (result.status !== 0) {
    const stderr = Buffer.from(result.stderr ?? []).toString("utf8").trim();
    throw new Error(stderr || `git ${args[0]} 退出 ${result.status}`);
  }
  return Buffer.from(result.stdout ?? []).toString("utf8");
}

function assertRepository(root) {
  const result = spawnSync("git", ["-C", root, "rev-parse", "--is-inside-work-tree"], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  if (result.error || result.status !== 0 || result.stdout.trim() !== "true") {
    invalid("项目目录必须是git仓库");
  }
}

function assertBase(root, base) {
  if (typeof base !== "string" || base === "") invalid("需要明确的比较基线");
  if (base.startsWith("-")) invalid("无效的比较基线");
  const result = spawnSync("git", [
    "-C", root, "rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{commit}`,
  ], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) invalid(`无效的比较基线：${base}`);
}

function stringArray(value, name) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item === "")) {
    invalid(`${name}必须是非空字符串数组`);
  }
  return value.map(normalizePath);
}

export function readPlatformRiskConfig(file, { cwd = process.cwd() } = {}) {
  if (file === null || file === undefined) {
    return { testPattern: undefined, orchestration: [], journeys: [], alwaysRun: [] };
  }
  const path = isAbsolute(file) ? file : resolve(cwd, file);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    invalid(`无法读取配置：${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    invalid("配置必须是JSON对象");
  }
  const unknown = Object.keys(parsed).filter((key) => !CONFIG_KEYS.has(key));
  if (unknown.length > 0) invalid(`未知配置键：${unknown.join("、")}`);
  let testPattern;
  if (parsed.testPattern !== undefined) {
    if (typeof parsed.testPattern !== "string" || parsed.testPattern === "") {
      invalid("testPattern必须是非空正则源");
    }
    try {
      testPattern = new RegExp(parsed.testPattern, "u");
    } catch {
      invalid("testPattern不是有效的正则源");
    }
  }
  return {
    testPattern,
    orchestration: stringArray(parsed.orchestration, "orchestration"),
    journeys: stringArray(parsed.journeys, "journeys"),
    alwaysRun: stringArray(parsed.alwaysRun, "alwaysRun"),
  };
}

export function parsePlatforms(value = "linux,windows,macos") {
  if (typeof value !== "string" || value === "") invalid("--platforms需要一个值");
  const platforms = value.split(",");
  if (platforms.some((platform) => !PLATFORMS.has(platform))) invalid("平台只允许linux、windows、macos、android");
  if (new Set(platforms).size !== platforms.length) invalid("平台不能重复");
  return platforms;
}

export function localPlatform(platform = process.platform) {
  const names = { win32: "windows", darwin: "macos", linux: "linux" };
  const local = names[platform];
  if (!local) invalid(`不支持的本机平台：${platform}`);
  return local;
}

// REF...HEAD语义：从REF与HEAD的合并基点比较到工作区（含已提交与未提交改动），基线分支独有的改动不计入。
function mergeBase(root, base) {
  return runGit(root, ["merge-base", "--end-of-options", base, "HEAD"]).trim();
}

// 改动路径：开启重命名检测，重命名与复制的来源、目标路径都计入（路径规则两边都看）。
function changedPaths(root, from) {
  const fields = runGit(root, ["diff", "-M", "--name-status", "-z", from, "--"])
    .split("\0")
    .filter(Boolean);
  const paths = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index];
    index += 1;
    if (/^[RC]/u.test(status)) {
      paths.push(fields[index], fields[index + 1]);
      index += 2;
    } else {
      paths.push(fields[index]);
      index += 1;
    }
  }
  const untracked = runGit(root, ["ls-files", "--others", "--exclude-standard", "-z"])
    .split("\0")
    .filter(Boolean);
  return [...new Set([...paths, ...untracked].filter(Boolean).map(gitPath))].sort();
}

// git对含引号、反斜杠或控制字符的路径输出C风格带引号形式（即使core.quotePath=false）；解码为真实路径。
function unquoteGitPath(value) {
  const text = value.split("\t")[0];
  if (!(text.length >= 2 && text.startsWith("\"") && text.endsWith("\""))) return text;
  const bytes = [];
  // 按码点遍历：BMP以外的字符（如emoji）由代理对组成，按码元处理会被拆坏。
  const body = Array.from(text.slice(1, -1));
  const simple = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, "\"": 34, "\\": 92 };
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index];
    if (character !== "\\") {
      bytes.push(...Buffer.from(character, "utf8"));
      continue;
    }
    const next = body[index + 1];
    if (/[0-7]/u.test(next ?? "")) {
      const octal = body.slice(index + 1, index + 4).join("");
      bytes.push(Number.parseInt(octal, 8));
      index += 3;
    } else if (Object.hasOwn(simple, next)) {
      bytes.push(simple[next]);
      index += 1;
    } else {
      bytes.push(...Buffer.from(character, "utf8"));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function diffSidePath(text, prefix) {
  const path = unquoteGitPath(text);
  return gitPath(path.startsWith(prefix) ? path.slice(prefix.length) : path);
}

// 一次取全部差异（带重命名检测），按文件归集改动行：纯重命名没有块，不产生改动行；删除文件按旧路径归集。
function changedLinesByPath(root, from) {
  const diff = runGit(root, [
    "-c", "core.quotePath=false",
    "diff", "-M", "--no-ext-diff", "--no-color", "--unified=0", from, "--",
  ]);
  const byPath = new Map();
  let oldPath = null;
  let current = null;
  let oldLine = 0;
  let newLine = 0;
  let hunk = false;
  for (const text of diff.split("\n")) {
    if (text.startsWith("diff --git ")) {
      oldPath = null;
      current = null;
      hunk = false;
      continue;
    }
    if (!hunk && text.startsWith("--- ")) {
      oldPath = text === "--- /dev/null" ? null : diffSidePath(text.slice(4), "a/");
      continue;
    }
    if (!hunk && text.startsWith("+++ ")) {
      current = text === "+++ /dev/null"
        ? oldPath
        : diffSidePath(text.slice(4), "b/");
      if (current !== null && !byPath.has(current)) byPath.set(current, []);
      continue;
    }
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(text);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      hunk = true;
      continue;
    }
    if (!hunk || current === null || text.startsWith("\\ No newline")) continue;
    const rows = byPath.get(current);
    if (text.startsWith("+")) {
      rows.push({ line: newLine, text: text.slice(1) });
      newLine += 1;
    } else if (text.startsWith("-")) {
      rows.push({ line: oldLine, text: text.slice(1) });
      oldLine += 1;
    } else {
      oldLine += 1;
      newLine += 1;
    }
  }
  return byPath;
}

function changedLines(root, path, untracked, byPath) {
  if (untracked.has(path)) {
    const absolute = join(root, ...path.split("/"));
    if (!existsSync(absolute) || !statSync(absolute).isFile()) return [];
    return readFileSync(absolute, "utf8").split(/\n/u).map((text, index) => ({ line: index + 1, text }));
  }
  return byPath.get(path) ?? [];
}

// 文档与网页是说明文字：其中出现rename、chmod等字样不代表代码行为，不做改动行关键词扫描（路径规则照常）。
const PROSE_FILE = /\.(?:md|markdown|txt|rst|adoc|html?)$/iu;

function lineMatches(text, fileHasSqlite) {
  const matches = [];
  const add = (risk, term, platforms) => matches.push({ risk, term, platforms });
  for (const [term, pattern] of [
    ["realpath", /\brealpath(?:Sync)?\b/u],
    ["path.sep", /\bpath\s*\.\s*sep\b/u],
    ["sep", /\bsep\b/u],
    ["relative(", /\brelative\s*\(/u],
    ["isAbsolute(", /\bisAbsolute\s*\(/u],
    ["tmpdir(", /\btmpdir\s*\(/u],
    ["\\\\", /\\\\/u],
  ]) {
    if (pattern.test(text)) add("path", term, ["windows", "macos"]);
  }
  if (/\.toLowerCase\s*\(\s*\)/u.test(text)
    && /path|file|dir|root|resolve|relative|sep|slash|[\\/]/iu.test(text)) {
    add("path", "toLowerCase()路径比较", ["windows", "macos"]);
  }
  for (const [term, pattern] of [
    ["chmod", /\bchmod(?:Sync)?\b/u],
    ["0o权限", /\b0o[0-7]{3}\b/u],
    ["mode:", /\bmode\s*:/u],
    ["X_OK", /\bX_OK\b/u],
    ["access(", /\baccess(?:Sync)?\s*\(/u],
  ]) if (pattern.test(text)) add("permissions", term, ["windows"]);
  for (const [term, pattern] of [
    ["rename", /\brename(?:Sync)?\b/u],
    ["link(", /\blink(?:Sync)?\s*\(/u],
    ["copyFile", /\bcopyFile(?:Sync)?\b/u],
    ["unlink", /\bunlink(?:Sync)?\b/u],
    ["rmSync", /\brmSync\b/u],
    ["EEXIST", /\bEEXIST\b/u],
    ["EBUSY", /\bEBUSY\b/u],
    ["EPERM", /\bEPERM\b/u],
  ]) if (pattern.test(text)) add("file-replace", term, ["windows"]);
  if (/\bDatabaseSync\b/u.test(text)) add("sqlite-cleanup", "DatabaseSync", ["windows"]);
  if (/\.close\s*\(\s*\)/u.test(text) && fileHasSqlite) add("sqlite-cleanup", ".close()与sqlite", ["windows"]);
  for (const [term, pattern] of [
    ["-wal", /-wal\b/u],
    ["-shm", /-shm\b/u],
  ]) if (pattern.test(text)) add("sqlite-cleanup", term, ["windows"]);
  for (const [term, pattern] of [
    ["spawn", /\bspawn(?:Sync)?\b/u],
    ["execFile", /\bexecFile(?:Sync)?\b/u],
    [".kill(", /\.kill\s*\(/u],
    ["SIGTERM", /\bSIGTERM\b/u],
    ["SIGKILL", /\bSIGKILL\b/u],
    ["detached", /\bdetached\b/u],
    ["windowsHide", /\bwindowsHide\b/u],
  ]) if (pattern.test(text)) add("process", term, ["windows"]);
  for (const [term, pattern] of [
    ["hooks", /\bhooks\b/u],
    ["settings.json", /settings\.json/u],
  ]) if (pattern.test(text)) add("host-integration", term, ["windows"]);
  for (const [term, pattern] of [
    ["\\r\\n", /\\r\\n/u],
    ["os.EOL", /\bos\s*\.\s*EOL\b/u],
    ["CRLF", /\bCRLF\b/u],
    ["autocrlf", /\bautocrlf\b/iu],
  ]) if (pattern.test(text)) add("line-endings", term, ["windows"]);
  return matches;
}

function orchestrationMatch(path, configured) {
  return configured.find((entry) => path === entry || path.startsWith(entry)) ?? null;
}

function testsForPath(plan, path) {
  return plan.tests.filter((test) => (plan.reasons[test] ?? []).some((reason) => reason.includes(path)));
}

function addPlatformTests(map, platform, tests, local) {
  if (platform === "android") {
    map.set(platform, { tests: [], local: false, status: "unverified-no-runner" });
    return;
  }
  const current = map.get(platform) ?? {
    tests: [],
    local: platform === local,
    status: platform === local ? "local" : "needs-remote",
  };
  current.tests = [...new Set([...current.tests, ...tests])].sort();
  map.set(platform, current);
}

export function analyzePlatformRisk(options) {
  if (!options || typeof options.project !== "string" || options.project === "") invalid("--project需要一个值");
  const root = resolve(options.project);
  if (!existsSync(root) || !statSync(root).isDirectory()) invalid("--project必须是已存在的目录");
  assertRepository(root);
  assertBase(root, options.base);
  const platforms = Array.isArray(options.platforms)
    ? parsePlatforms(options.platforms.join(","))
    : parsePlatforms(options.platforms);
  const local = localPlatform(options.processPlatform);
  const config = options.config ?? readPlatformRiskConfig(options.configFile, { cwd: options.cwd });
  const plan = planAffectedTests({
    root,
    base: options.base,
    ...(config.testPattern ? { testPattern: config.testPattern } : {}),
    alwaysRun: config.alwaysRun.map((path) => ({ path, reason: "配置为始终运行" })),
  });
  const from = mergeBase(root, options.base);
  const changed = changedPaths(root, from);
  const docOnly = changed.length > 0 && changed.every((path) => path.endsWith(".md"));
  if (docOnly) {
    return {
      base: options.base,
      local,
      platforms,
      docOnly: true,
      rows: [],
      byPlatform: { [local]: { tests: plan.tests, local: true, status: "local" } },
    };
  }

  const untracked = new Set(runGit(root, ["ls-files", "--others", "--exclude-standard", "-z"])
    .split("\0").filter(Boolean).map(gitPath));
  const byPath = changedLinesByPath(root, from);
  const rows = [];
  for (const path of changed) {
    const lines = changedLines(root, path, untracked, byPath);
    let fullText = lines.map((row) => row.text).join("\n");
    const absolute = join(root, ...path.split("/"));
    if (existsSync(absolute) && statSync(absolute).isFile()) {
      try {
        fullText += `\n${readFileSync(absolute, "utf8")}`;
      } catch {
        // 无法读取时仍扫描git差异。
      }
    }
    const fileHasSqlite = /sqlite/iu.test(fullText);
    const related = testsForPath(plan, path);
    for (const { line, text } of PROSE_FILE.test(path) ? [] : lines) {
      for (const match of lineMatches(text, fileHasSqlite)) {
        rows.push({
          change: path,
          line,
          risk: match.risk,
          platforms: match.platforms.filter((platform) => platforms.includes(platform)),
          tests: related,
          reason: `改动行匹配：${match.term}`,
        });
      }
    }
    if (path.startsWith("hosts/")) {
      rows.push({
        change: path,
        line: 0,
        risk: "host-integration",
        platforms: platforms.filter((platform) => platform === "windows"),
        tests: related,
        reason: "路径匹配：hosts/",
      });
    }
    const orchestration = orchestrationMatch(path, config.orchestration);
    if (orchestration !== null) {
      rows.push({
        change: path,
        line: 0,
        risk: "orchestration",
        platforms: [...platforms],
        tests: [...new Set([...related, ...config.journeys])].sort(),
        reason: `编排路径匹配：${orchestration}`,
      });
    }
  }
  rows.sort((left, right) => left.change.localeCompare(right.change)
    || left.line - right.line
    || left.risk.localeCompare(right.risk)
    || left.reason.localeCompare(right.reason));

  const byPlatform = new Map();
  addPlatformTests(byPlatform, local, plan.tests, local);
  for (const row of rows) {
    for (const platform of row.platforms) addPlatformTests(byPlatform, platform, row.tests, local);
  }
  if (platforms.includes("android")) addPlatformTests(byPlatform, "android", [], local);
  if (rows.length === 0 && !platforms.includes("android")) {
    return {
      base: options.base,
      local,
      platforms,
      docOnly: false,
      rows,
      byPlatform: { [local]: byPlatform.get(local) },
    };
  }
  const ordered = {};
  for (const platform of [local, ...platforms]) {
    if (byPlatform.has(platform) && !Object.hasOwn(ordered, platform)) ordered[platform] = byPlatform.get(platform);
  }
  return { base: options.base, local, platforms, docOnly: false, rows, byPlatform: ordered };
}

