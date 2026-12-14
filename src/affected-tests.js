import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, posix, resolve } from "node:path";

import { scanJavaScriptLexical } from "./js-lexical.js";

const DEFAULT_TEST_PATTERN = /(?:^|\/)(?:(?:[^/]+\.test|[^/]+-test|[^/]+_test|test-[^/]+|test)\.(?:cjs|mjs|js)|test\/.+\.(?:cjs|mjs|js))$/u;
const DEFAULT_GRAPH_PATTERN = /\.(?:cjs|mjs|js)$/u;
const DEFAULT_IGNORE_PATTERN = /(^|\/)node_modules\//u;

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  throw error;
}

function matches(pattern, value) {
  pattern.lastIndex = 0;
  return pattern.test(value);
}

function normalizePath(value) {
  const normalized = posix.normalize(value.replaceAll("\\", "/"));
  return normalized.startsWith("./") ? normalized.slice(2) : normalized;
}

function runGit(root, args, { invalidRepository = false } = {}) {
  const result = spawnSync("git", ["-C", root, ...args], {
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
    shell: false,
    windowsHide: true,
  });
  if (result.error) {
    if (invalidRepository) invalid("项目目录必须是git仓库");
    throw new Error(`无法运行 git：${result.error.message}`);
  }
  if (result.status !== 0) {
    if (invalidRepository) invalid("项目目录必须是git仓库");
    const stderr = Buffer.from(result.stderr ?? []).toString("utf8").trim();
    throw new Error(stderr || `git ${args[0]} 退出 ${result.status}`);
  }
  return Buffer.from(result.stdout ?? []).toString("utf8");
}

function assertRepository(root) {
  const output = runGit(root, ["rev-parse", "--is-inside-work-tree"], { invalidRepository: true }).trim();
  if (output !== "true") invalid("项目目录必须是git仓库");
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

function hasHead(root) {
  const result = spawnSync("git", ["-C", root, "rev-parse", "--verify", "--quiet", "HEAD"], {
    encoding: "buffer",
    shell: false,
    windowsHide: true,
  });
  if (result.error) throw new Error(`无法运行 git：${result.error.message}`);
  return result.status === 0;
}

function changedFiles(root, base) {
  const statuses = new Map();
  if (!hasHead(root)) {
    // 尚无提交：已暂存与未跟踪的文件都按新增处理；--base无从比较。
    if (base !== null) invalid("仓库尚无提交，不能使用--base");
    for (const path of repositoryFiles(root)) mergeStatus(statuses, path, "A");
    return statuses;
  }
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
  // CommonJS项目直接用require；ESM项目经createRequire得到的名字在下方补入。
  const requireNames = new Set(["require"]);
  for (const match of lexical.code.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*createRequire\s*\(/gu)) {
    requireNames.add(match[1]);
  }
  for (const literal of lexical.literals) {
    if (typeof literal.value !== "string" || !literal.value.startsWith(".")) continue;
    const prefix = lexical.code.slice(0, literal.start);
    const dynamic = /\bimport\s*\(\s*$/u.test(prefix);
    const from = /(?:^|[;\n])\s*(?:import|export)\b[^;]*\bfrom\s*$/u.test(prefix);
    const bare = /(?:^|[;\n])\s*import\s*$/u.test(prefix);
    const required = [...requireNames].some((name) => {
      const escaped = name.split("$").join("\\$");
      return new RegExp(`\\b${escaped}\\s*\\(\\s*$`, "u").test(prefix);
    });
    // import()/require() 的参数须恰为单一字面量。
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

function referencesPath(text, changedPath, scanned = null) {
  const lexical = scanned ?? scanJavaScriptLexical(text);
  if (lexical.literals.some((literal) => typeof literal.value === "string"
    && literal.value.replaceAll("\\", "/").includes(changedPath))) return true;
  const segments = changedPath.split("/");
  return callLiteralGroups(lexical).some((values) => hasOrderedSegments(values, segments));
}

function closureAnalysis(text) {
  const lexical = scanJavaScriptLexical(text);
  return {
    lexical,
    imports: importSpecifiers(text),
    literalDirectories: lexical.literals
      .map((literal) => typeof literal.value === "string" ? literal.value : null)
      .filter((value) => value !== null)
      .map((value) => normalizePath(value).replace(/\/+$/u, () => ""))
      .filter(Boolean),
  };
}

function addReason({ reasons, tests, candidates, skipped, directlyChanged }, test, reason) {
  const normalized = normalizePath(test);
  if (!candidates.has(normalized)) return;
  if (skipped.has(normalized) && !directlyChanged.has(normalized)) return;
  tests.add(normalized);
  const rows = reasons.get(normalized) ?? new Set();
  rows.add(reason);
  reasons.set(normalized, rows);
}

function validateOptions(options) {
  if (!options || typeof options.root !== "string" || options.root === "") {
    invalid("root是必填目录");
  }
  const root = resolve(options.root);
  if (!existsSync(root) || !statSync(root).isDirectory()) invalid("root必须是已存在的目录");
  for (const [name, value] of [
    ["testPattern", options.testPattern ?? DEFAULT_TEST_PATTERN],
    ["graphPattern", options.graphPattern ?? DEFAULT_GRAPH_PATTERN],
    ["ignorePattern", options.ignorePattern ?? DEFAULT_IGNORE_PATTERN],
  ]) {
    if (!(value instanceof RegExp)) invalid(`${name}必须是RegExp`);
  }
  return root;
}

export function dependencyClosure(options) {
  const root = validateOptions(options);
  const ignorePattern = options.ignorePattern ?? DEFAULT_IGNORE_PATTERN;
  if (!Array.isArray(options.tests) || options.tests.some((test) => typeof test !== "string" || test === "")) {
    invalid("tests必须是字符串数组");
  }

  assertRepository(root);
  const files = repositoryFiles(root)
    .filter((path) => !matches(ignorePattern, path))
    .filter((path) => existsSync(join(root, ...path.split("/"))));
  const knownFiles = new Set(files);
  const directories = new Map();
  for (const path of files) {
    let directory = posix.dirname(path);
    while (directory !== "." && directory !== "/") {
      const rows = directories.get(directory) ?? [];
      rows.push(path);
      directories.set(directory, rows);
      directory = posix.dirname(directory);
    }
  }
  for (const rows of directories.values()) rows.sort();

  const analyses = new Map();
  function analysis(path) {
    if (!analyses.has(path)) {
      let text = "";
      try {
        text = readFileSync(join(root, ...path.split("/")), "utf8");
      } catch {
        // 不可读文件仍留在闭包；cacheKey会把其内容哈希记为null。
      }
      analyses.set(path, { text, ...closureAnalysis(text) });
    }
    return analyses.get(path);
  }

  // 全局文件按磁盘是否存在判断，不受.gitignore影响（有的项目忽略锁文件，但它仍决定依赖版本）。
  const globals = [
    "package.json",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "pnpm-lock.yaml",
    "yarn.lock",
  ].filter((path) => !matches(ignorePattern, path) && existsSync(join(root, path)));
  const result = new Map();
  for (const requested of options.tests) {
    const test = normalizePath(requested);
    const closure = new Set();
    const queue = [];
    function enqueue(path, { force = false } = {}) {
      if ((!force && !knownFiles.has(path)) || closure.has(path)) return;
      closure.add(path);
      queue.push(path);
    }
    enqueue(test);
    for (const path of globals) enqueue(path, { force: true });
    while (queue.length > 0) {
      const current = queue.shift();
      const currentAnalysis = analysis(current);
      for (const specifier of currentAnalysis.imports) {
        enqueue(resolveSpecifier(current, specifier, knownFiles));
      }
      for (const path of files) {
        if (path !== current && referencesPath(currentAnalysis.text, path, currentAnalysis.lexical)) enqueue(path);
      }
      for (const directory of currentAnalysis.literalDirectories) {
        for (const path of directories.get(directory) ?? []) enqueue(path);
      }
    }
    result.set(test, [...closure].sort());
  }
  return result;
}

export function planAffectedTests(options) {
  const root = validateOptions(options);
  const base = options.base ?? null;
  const testPattern = options.testPattern ?? DEFAULT_TEST_PATTERN;
  const graphPattern = options.graphPattern ?? DEFAULT_GRAPH_PATTERN;
  const ignorePattern = options.ignorePattern ?? DEFAULT_IGNORE_PATTERN;
  const noTestPatterns = options.noTestPatterns ?? [];
  const ruleTests = options.ruleTests ?? (() => []);
  const alwaysRun = options.alwaysRun ?? [];
  const skipUnlessChanged = options.skipUnlessChanged ?? [];
  const fallbackTests = options.fallbackTests ?? ((_root, candidates) => candidates);

  assertRepository(root);
  const statuses = changedFiles(root, base);
  const changed = [...statuses.keys()].sort();
  if (changed.length === 0) {
    return { base, changed: [], tests: [], reasons: {}, unmapped: [], journeysSkipped: [] };
  }

  const files = repositoryFiles(root);
  const allFiles = new Set(files);
  const readableFiles = files.filter((path) => existsSync(join(root, ...path.split("/"))));
  const includedFiles = readableFiles.filter((path) => !matches(ignorePattern, path));
  const candidates = new Set(includedFiles.filter((path) => matches(testPattern, path)));
  const graphFiles = includedFiles.filter((path) => matches(graphPattern, path));
  const skipped = new Set(skipUnlessChanged.map(normalizePath));
  const directlyChanged = new Set(changed.filter((path) => skipped.has(path)));
  const tests = new Set();
  const reasons = new Map();
  const mapped = new Set();
  const selection = { reasons, tests, candidates, skipped, directlyChanged };

  for (const path of changed) {
    if (matches(testPattern, path) && candidates.has(path)) {
      addReason(selection, path, "测试文件本身发生改动");
      mapped.add(path);
    }
  }

  const reverse = reverseDependencies(root, graphFiles, allFiles);
  function selectImporters(changedPath, start, chain, reason) {
    const queue = [[start, chain]];
    const visited = new Set([start]);
    while (queue.length > 0) {
      const [target, currentChain] = queue.shift();
      if (candidates.has(target)) {
        mapped.add(changedPath);
        addReason(selection, target, `${reason}：${currentChain.join(" -> ")}`);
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
    readableGraph.set(path, readFileSync(join(root, ...path.split("/")), "utf8"));
  }
  for (const changedPath of changed) {
    for (const [path, text] of readableGraph) {
      if (!referencesPath(text, changedPath)) continue;
      // 只有引用链到达测试时才算已映射（selectImporters内标记），否则仍回退全量。
      selectImporters(changedPath, path, [path, changedPath], "路径引用链");
    }
  }

  for (const path of changed) {
    const selected = ruleTests(path, statuses.get(path)) ?? [];
    if (selected.length > 0) mapped.add(path);
    for (const test of selected) addReason(selection, test, `规则映射：${path}`);
  }

  for (const row of alwaysRun) {
    if (!row || typeof row.path !== "string") continue;
    addReason(selection, row.path, row.reason ?? "配置为始终运行");
  }

  const unmapped = changed.filter((path) => !mapped.has(path)
    && !matches(testPattern, path)
    && !noTestPatterns.some((pattern) => matches(pattern, path)));
  if (unmapped.length > 0) {
    const fallback = fallbackTests(root, [...candidates].sort()) ?? [];
    for (const test of fallback) {
      addReason(selection, test, `回退：未映射改动 ${unmapped.join("、")}`);
    }
  }

  const sortedTests = [...tests].sort();
  const serializedReasons = {};
  for (const test of sortedTests) serializedReasons[test] = [...(reasons.get(test) ?? [])].sort();
  const journeysSkipped = [...skipped]
    .filter((path) => candidates.has(path) && !directlyChanged.has(path))
    .sort();
  return { base, changed, tests: sortedTests, reasons: serializedReasons, unmapped, journeysSkipped };
}
