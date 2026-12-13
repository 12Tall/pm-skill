#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { JOURNEY_FILES } from "./test-full.js";
import { scanJavaScriptLexical } from "./test-portability.js";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_PATTERN = /^test\/.+\.test\.js$/u;
const GRAPH_PATTERN = /^(?:src|scripts|hosts|test)\/.+\.js$/u;
const NO_TEST_PATTERNS = [
  /^PROGRESS\.md$/u,
  /^progress\//u,
  /^\.gitignore$/u,
  /^LICENSE$/u,
];
const USAGE = {
  usage: "node scripts/test-affected.js [--base REF] [--list|--run] [--root DIR]",
  options: {
    "--base": "并入 REF...HEAD 的已提交改动",
    "--list": "只列出按改动挑选的测试（默认）",
    "--run": "列出后运行挑选的测试",
    "--root": "仓库根目录",
    "--help": "显示此 JSON 用法",
  },
};

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  throw error;
}

function normalizePath(value) {
  const normalized = posix.normalize(value.replaceAll("\\", "/"));
  return normalized.startsWith("./") ? normalized.slice(2) : normalized;
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (!["--base", "--list", "--run", "--root"].includes(option)) {
      invalid(`未知参数：${option ?? ""}`);
    }
    if (values.has(option)) invalid(`${option} 只能提供一次`);
    if (option === "--list" || option === "--run") {
      values.set(option, true);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value === "" || value.startsWith("--")) {
      invalid(`${option} 需要一个值`);
    }
    values.set(option, value);
    index += 1;
  }
  if (values.has("--list") && values.has("--run")) invalid("--list 与 --run 不能同时使用");
  return {
    help: false,
    base: values.get("--base") ?? null,
    mode: values.has("--run") ? "run" : "list",
    root: resolve(values.get("--root") ?? DEFAULT_ROOT),
  };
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

function mergeStatus(statuses, path, status) {
  const normalized = normalizePath(path);
  const current = statuses.get(normalized);
  if (!current || current === "M") statuses.set(normalized, status);
}

function parseNameStatus(output, statuses) {
  const fields = output.split("\0").filter(Boolean);
  for (let index = 0; index < fields.length;) {
    const status = fields[index];
    index += 1;
    if (/^[RC]/u.test(status)) {
      const oldPath = fields[index];
      const newPath = fields[index + 1];
      if (oldPath === undefined || newPath === undefined) throw new Error("git 重命名输出不完整");
      mergeStatus(statuses, oldPath, "R");
      mergeStatus(statuses, newPath, "R");
      index += 2;
    } else {
      const path = fields[index];
      if (path === undefined) throw new Error("git 改动输出不完整");
      mergeStatus(statuses, path, status[0] ?? "M");
      index += 1;
    }
  }
}

function changedFiles(root, base) {
  const statuses = new Map();
  parseNameStatus(runGit(root, ["diff", "--name-status", "-z", "--find-renames", "HEAD"]), statuses);
  const untracked = runGit(root, ["ls-files", "--others", "--exclude-standard", "-z"])
    .split("\0")
    .filter(Boolean);
  for (const path of untracked) mergeStatus(statuses, path, "A");
  if (base !== null) {
    parseNameStatus(runGit(root, [
      "diff", "--name-status", "-z", "--find-renames", `${base}...HEAD`,
    ]), statuses);
  }
  return statuses;
}

function repositoryFiles(root) {
  return runGit(root, ["ls-files", "-co", "--exclude-standard", "-z"])
    .split("\0")
    .filter(Boolean)
    .map(normalizePath)
    .sort();
}

function importSpecifiers(text) {
  const lexical = scanJavaScriptLexical(text);
  const specifiers = [];
  const requireNames = new Set();
  for (const match of lexical.code.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*createRequire\s*\(/gu)) {
    requireNames.add(match[1]);
  }
  for (const literal of lexical.literals) {
    if (typeof literal.value !== "string" || !literal.value.startsWith(".")) continue;
    const prefix = lexical.code.slice(0, literal.start);
    const dynamic = /\bimport\s*\(\s*$/u.test(prefix);
    const from = /(?:^|[;\n])\s*(?:import|export)\b[^;]*\bfrom\s*$/u.test(prefix);
    const bare = /(?:^|[;\n])\s*import\s*$/u.test(prefix);
    const required = [...requireNames].some((name) => new RegExp(`\\b${name.replaceAll("$", "\\$")}\\s*\\(\\s*$`, "u").test(prefix));
    // import()/require() 的参数须恰为单一字面量：字面量后紧跟“)”，含拼接等运算时不建依赖。
    const closes = /^\s*\)/u.test(lexical.code.slice(literal.end));
    if (((dynamic || required) && closes) || from || bare) specifiers.push(literal.value);
  }
  return specifiers;
}

function resolveSpecifier(importer, specifier, knownFiles) {
  const base = normalizePath(posix.join(posix.dirname(importer), specifier));
  const choices = extname(base) === "" ? [base, `${base}.js`, `${base}/index.js`] : [base];
  return choices.find((choice) => knownFiles.has(choice)) ?? choices[0];
}

function reverseDependencies(root, graphFiles, allFiles) {
  const reverse = new Map();
  for (const importer of graphFiles) {
    const text = readFileSync(join(root, ...importer.split("/")), "utf8");
    for (const specifier of importSpecifiers(text)) {
      const target = resolveSpecifier(importer, specifier, allFiles);
      const importers = reverse.get(target) ?? new Set();
      importers.add(importer);
      reverse.set(target, importers);
    }
  }
  return reverse;
}

function callLiteralGroups(lexical) {
  const stack = [];
  const groups = [];
  for (let index = 0; index < lexical.code.length; index += 1) {
    if (lexical.code[index] === "(") stack.push(index);
    else if (lexical.code[index] === ")" && stack.length > 0) {
      const start = stack.pop();
      groups.push(lexical.literals
        .filter((literal) => literal.start > start && literal.end <= index)
        .map((literal) => literal.value)
        .filter((value) => typeof value === "string"));
    }
  }
  return groups;
}

function hasOrderedSegments(values, segments) {
  let wanted = 0;
  for (const value of values) {
    if (value === segments[wanted]) wanted += 1;
    if (wanted === segments.length) return true;
  }
  return false;
}

function referencesPath(text, changedPath) {
  const lexical = scanJavaScriptLexical(text);
  if (lexical.literals.some((literal) => typeof literal.value === "string"
    && literal.value.replaceAll("\\", "/").includes(changedPath))) return true;
  const segments = changedPath.split("/");
  return callLiteralGroups(lexical).some((values) => hasOrderedSegments(values, segments));
}

function npmTestFiles(root) {
  const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const command = packageJson.scripts?.test;
  if (typeof command !== "string") throw new Error("package.json 缺少 scripts.test");
  return command.split(/\s+/u).filter((argument) => TEST_PATTERN.test(normalizePath(argument)));
}

function addReason(reasons, tests, test, reason, candidates) {
  if (!candidates.has(test)) return;
  tests.add(test);
  const rows = reasons.get(test) ?? new Set();
  rows.add(reason);
  reasons.set(test, rows);
}

function ruleTests(path, status) {
  const rows = [];
  const structuralJs = /^(?:src|scripts|hosts)\/.+\.js$/u.test(path)
    && ["A", "D", "R"].includes(status);
  if (structuralJs) rows.push(
    "test/capabilities-acceptance.test.js",
    "test/capabilities.test.js",
  );
  if (path.endsWith(".md")) rows.push("test/docs-prose.test.js", "test/doc-links.test.js");
  if (path === "SKILL.md" || path.startsWith("roles/")) rows.push("test/skill-router.test.js");
  if (["src/mandatory-rules.js", "AGENTS.md", "SKILL.md"].includes(path)) rows.push(
    "test/mandatory-rules.test.js",
    "test/mandatory-rules-acceptance.test.js",
  );
  if (path === "package.json") rows.push(
    "test/test-entrypoints.test.js",
    "test/test-entrypoints-acceptance.test.js",
  );
  if (path.startsWith(".github/workflows/")) rows.push(
    "test/release-workflow.test.js",
    "test/ci-triage-acceptance.test.js",
  );
  if (path === "scripts/test-portability.js") rows.push("test/test-portability.test.js");
  if (path === "scripts/test-affected.js") rows.push("test/test-affected.test.js");
  return [...new Set(rows)];
}

export function planAffectedTests({ root = DEFAULT_ROOT, base = null } = {}) {
  const absoluteRoot = resolve(root);
  if (!existsSync(absoluteRoot) || !statSync(absoluteRoot).isDirectory()) {
    throw new Error("--root 必须是已存在的目录");
  }
  const statuses = changedFiles(absoluteRoot, base);
  const changed = [...statuses.keys()].sort();
  if (changed.length === 0) {
    return { base, changed: [], tests: [], reasons: {}, unmapped: [], journeysSkipped: [] };
  }

  const files = repositoryFiles(absoluteRoot);
  const allFiles = new Set(files);
  const readableFiles = files.filter((path) => existsSync(join(absoluteRoot, ...path.split("/"))));
  const candidates = new Set(readableFiles.filter((path) => TEST_PATTERN.test(path)));
  const graphFiles = readableFiles.filter((path) => GRAPH_PATTERN.test(path));
  const journeys = new Set(JOURNEY_FILES);
  const directlyChangedJourneys = new Set(changed.filter((path) => journeys.has(path)));
  const tests = new Set();
  const reasons = new Map();
  const mapped = new Set();

  for (const path of changed) {
    if (TEST_PATTERN.test(path) && candidates.has(path)) {
      addReason(reasons, tests, path, "测试文件本身发生改动", candidates);
      mapped.add(path);
    }
  }

  const reverse = reverseDependencies(absoluteRoot, graphFiles, allFiles);
  function selectImporters(changedPath, start, chain, reason) {
    const queue = [[start, chain]];
    const visited = new Set([start]);
    while (queue.length > 0) {
      const [target, currentChain] = queue.shift();
      if (candidates.has(target)) {
        mapped.add(changedPath);
        if (!journeys.has(target) || directlyChangedJourneys.has(target)) {
          addReason(reasons, tests, target, `${reason}：${currentChain.join(" -> ")}`, candidates);
        }
      }
      for (const importer of [...(reverse.get(target) ?? [])].sort()) {
        if (visited.has(importer)) continue;
        visited.add(importer);
        queue.push([importer, [importer, ...currentChain]]);
      }
    }
  }

  for (const changedPath of changed.filter((path) => /\.(?:[cm]?js)$/u.test(path))) {
    selectImporters(changedPath, changedPath, [changedPath], "依赖链");
  }

  const readableGraph = new Map();
  for (const path of graphFiles) {
    readableGraph.set(path, readFileSync(join(absoluteRoot, ...path.split("/")), "utf8"));
  }
  for (const changedPath of changed) {
    for (const [path, text] of readableGraph) {
      if (!referencesPath(text, changedPath)) continue;
      mapped.add(changedPath);
      selectImporters(changedPath, path, [path, changedPath], "路径引用链");
    }
  }

  for (const path of changed) {
    const selected = ruleTests(path, statuses.get(path));
    if (selected.length > 0) mapped.add(path);
    for (const test of selected) {
      addReason(reasons, tests, test, `规则映射：${path}`, candidates);
    }
  }

  addReason(reasons, tests, "test/test-portability.test.js", "任何改动均必跑可移植性检查", candidates);

  const unmapped = changed.filter((path) => !mapped.has(path)
    && !TEST_PATTERN.test(path)
    && !NO_TEST_PATTERNS.some((pattern) => pattern.test(path)));
  if (unmapped.length > 0) {
    for (const test of npmTestFiles(absoluteRoot)) {
      addReason(reasons, tests, test, `回退：未映射改动 ${unmapped.join("、")}`, candidates);
    }
  }

  const sortedTests = [...tests].sort();
  const serializedReasons = {};
  for (const test of sortedTests) serializedReasons[test] = [...(reasons.get(test) ?? [])].sort();
  const journeysSkipped = JOURNEY_FILES
    .filter((path) => candidates.has(path) && !directlyChangedJourneys.has(path))
    .sort();
  return { base, changed, tests: sortedTests, reasons: serializedReasons, unmapped, journeysSkipped };
}

function printError(error) {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    ...USAGE,
  })}\n`);
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${JSON.stringify(USAGE)}\n`);
    return 0;
  }
  const plan = planAffectedTests({ root: options.root, base: options.base });
  if (options.mode === "list") {
    process.stdout.write(`${JSON.stringify(plan)}\n`);
    return 0;
  }
  process.stderr.write(`${JSON.stringify(plan)}\n`);
  if (plan.tests.length === 0) return 0;
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", ...plan.tests], {
    cwd: options.root,
    env: process.env,
    shell: false,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw new Error(`无法运行测试：${result.error.message}`);
  return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    printError(error);
    process.exitCode = error?.code === "INVALID_ARGUMENT" ? 2 : 2;
  }
}
