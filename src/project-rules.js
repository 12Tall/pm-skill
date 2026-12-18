import { existsSync } from "node:fs";

import { hasConfirmedSecurityConstraints } from "./constraint-store.js";
import { renderMandatoryInjection } from "./mandatory-rules.js";
import { projectDatabasePath } from "./project-path.js";
import { prepareSqliteCli } from "./sqlite-cli.js";

export const PROJECT_RULES_VERSION = 1;
export const PROJECT_RULES_END = "（pm-skill项目规则结束）";

const definitions = [
  {
    id: "P1",
    name: "review-rounds",
    key: "rules.reviewRounds",
    title: "审查轮次",
    params: [],
    lines: [
      "每个任务推送前由新的独立上下文审查；一轮没有已证实的bug即停，最多3轮",
      "第1轮看本任务改动与直接调用它的代码；第2、3轮只看上一轮的修复",
      "已证实=有复现或违反契约；先写失败测试再修复；只剩低级bug时修复后不再审查",
      "第3轮仍有中/高级bug：修复后只复审该修复1次，不通过交用户决定",
    ],
  },
  {
    id: "P2",
    name: "writing-language",
    key: "rules.writingLanguage",
    title: "文档语言",
    params: ["language"],
    lines: [
      "文档、代码注释、任务合同、子智能体提示、PR与发布说明、提交信息（含标题）用{language}",
      "保留feat/fix/docs等提交前缀；用户原话、代码标识符、命令、外部接口字段除外；旧文本不批量改写",
    ],
  },
  {
    id: "P3",
    name: "affected-tests",
    key: "rules.affectedTests",
    title: "只跑相关测试",
    params: ["command"],
    lines: [
      "每个任务只在本机当前平台与当前环境跑与改动相关的测试：`{command}`",
      "全量测试与多平台兼容只在正式版发布前进行并修正",
    ],
  },
  {
    id: "P4",
    name: "release-reuse",
    key: "rules.releaseReuse",
    title: "发布复用CI",
    params: ["workflow"],
    lines: [
      "正式版发布前对默认分支上的发布提交跑一次CI工作流`{workflow}`；失败按平台修正后再打标签",
      "发布工作流复用同一提交已全绿的CI结果，不重复测试；没有可复用结果时自行测试",
    ],
  },
  {
    id: "P5",
    name: "branch-parallel",
    key: "rules.branchParallel",
    title: "按分支并行开发",
    params: [],
    lines: [
      "并行且改动大或文件可能重叠的写任务：派工前列出建议的任务（组）与分支名，用户确认后才用git.task-branch-create建立",
      "每个分支一个仓库外的独立worktree，在其中派工、开发与局部测试；不在主工作区切换分支",
      "完成后用git.task-branch-status汇总；用户勾选后用git.task-branch-merge按依赖顺序逐个--no-ff合入",
      "合并冲突先自行在主工作区解决并重测，解决不了再问用户；合并与删除都不推送，推送另取同意",
      "合并后用test.affected-run --cache --base <合并前提交>，闭包未变的测试复用分支上的通过结果",
      "经用户同意后用git.task-branch-remove删除已合并的分支与worktree",
    ],
  },
  {
    id: "P6",
    name: "cross-platform-check",
    key: "rules.crossPlatformCheck",
    title: "合并前跨平台验证",
    params: ["platforms"],
    lines: [
      "项目声明支持的平台：{platforms}；派工前用platform.risk按明确基线列出改动→风险→平台→用例→理由",
      "本机已有的平台本机测；缺的桌面平台自动用platform.check-request在任务分支只跑受影响用例（开启本规则即同意，不逐次询问）",
      "有.github/pm-platform-targets.json时，缺的系统+架构目标同样自动用platform.target-request触发并后台取结果；Wine、QEMU等模拟只在CI跑，不在项目目录生成",
      "没有runner（如Android）、推送或触发失败、用例被跳过或未执行，都报“未验证”，不算通过；不推默认分支、不强推",
      "失败先归因（产品/测试/环境）再修；不用整文件跳过、扩大flaky名单或无条件重试代替修复",
      "原失败平台复测通过并在另一平台回归后，才用platform.failure-close关闭；发布前的完整验证不变",
    ],
  },
];

export const PROJECT_RULES = Object.freeze(definitions.map((rule) => Object.freeze({
  ...rule,
  params: Object.freeze([...rule.params]),
  lines: Object.freeze([...rule.lines]),
})));

const RULE_KEYS = new Set(PROJECT_RULES.map(({ key }) => key));

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function codePoints(value) {
  return Array.from(value).length;
}

function validText(value, maximum) {
  return typeof value === "string" && codePoints(value) >= 1 && codePoints(value) <= maximum &&
    !/[\p{Cc}\u2028\u2029]/u.test(value);
}

function validParameter(name, value) {
  if (name === "language") return validText(value, 40);
  if (name === "command") return validText(value, 200);
  if (name === "workflow") {
    return typeof value === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/u.test(value);
  }
  if (name === "platforms") {
    if (typeof value !== "string" || value === "") return false;
    const platforms = value.split(",");
    const allowed = new Set(["linux", "windows", "macos", "android"]);
    return platforms.length >= 1 && platforms.length <= 4 &&
      platforms.every((platform) => allowed.has(platform)) &&
      new Set(platforms).size === platforms.length;
  }
  return false;
}

export function findProjectRule(idOrName) {
  return PROJECT_RULES.find(({ id, name }) => id === idOrName || name === idOrName) ?? null;
}

export function ruleValue(rule, { enabled, params = {} } = {}) {
  if (!PROJECT_RULES.includes(rule)) throw invalid("rule is invalid");
  if (typeof enabled !== "boolean") throw invalid("enabled must be a boolean");
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw invalid("params must be an object");
  }
  const supplied = Object.keys(params);
  const expected = enabled ? rule.params : [];
  if (supplied.length !== expected.length || supplied.some((name) => !expected.includes(name))) {
    throw invalid("rule parameters do not match the preset");
  }
  for (const name of expected) {
    if (!Object.hasOwn(params, name) || !validParameter(name, params[name])) {
      throw invalid(`${name} is invalid`);
    }
  }
  const value = { version: PROJECT_RULES_VERSION, enabled };
  for (const name of expected) value[name] = params[name];
  return JSON.stringify(value);
}

function parsedConfig(rule, value) {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const expected = parsed.enabled === true ? ["version", "enabled", ...rule.params] : ["version", "enabled"];
  const keys = Object.keys(parsed);
  if (keys.length !== expected.length || keys.some((key) => !expected.includes(key))) return null;
  if (parsed.version !== PROJECT_RULES_VERSION || typeof parsed.enabled !== "boolean") return null;
  if (parsed.enabled === false) return { enabled: false, config: null };
  const config = {};
  for (const name of rule.params) {
    if (!validParameter(name, parsed[name])) return null;
    config[name] = parsed[name];
  }
  return { enabled: true, config };
}

export function evaluateFacts(rows) {
  const byKey = new Map();
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (row && RULE_KEYS.has(row.key) && !byKey.has(row.key)) byKey.set(row.key, row);
    }
  }
  return PROJECT_RULES.map((rule) => {
    const row = byKey.get(rule.key);
    const base = {
      id: rule.id,
      name: rule.name,
      key: rule.key,
      title: rule.title,
      inputId: row?.inputId ?? null,
      updatedRevision: row?.updatedRevision ?? null,
    };
    if (!row) return { ...base, state: "off" };
    if (row.certainty !== "confirmed") {
      return { ...base, state: "invalid", problem: "not-confirmed" };
    }
    const parsed = parsedConfig(rule, row.value);
    if (parsed === null) return { ...base, state: "invalid", problem: "invalid-value" };
    if (!parsed.enabled) return { ...base, state: "off" };
    return { ...base, state: "on", config: parsed.config };
  });
}

function unreadableReason(error) {
  if (error?.code === "UNSAFE_PROJECT_PATH" || error?.code === "INVALID_ARGUMENT") return "unsafe-path";
  const text = `${error?.code ?? ""} ${error?.message ?? ""}`;
  if (/SQLITE_(?:BUSY|LOCKED)|database is locked/iu.test(text)) return "locked";
  if (/no such (?:table|column)|database schema/iu.test(text)) return "schema";
  return "error";
}

export function readProjectRules(projectDir) {
  let path;
  try {
    path = projectDatabasePath(projectDir);
  } catch (error) {
    return { status: "unreadable", reason: unreadableReason(error), rules: evaluateFacts([]) };
  }
  if (!existsSync(path)) return { status: "absent", rules: evaluateFacts([]) };

  let db;
  try {
    // 延迟加载node:sqlite并屏蔽其实验警告：宿主守卫导入本模块时不得因SQLite失败或输出警告。
    const { DatabaseSync } = prepareSqliteCli();
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 1000");
    const placeholders = PROJECT_RULES.map(() => "?").join(", ");
    const rows = db.prepare(`
      SELECT key, value, certainty, input_id, updated_revision
      FROM pm_project_facts
      WHERE key IN (${placeholders})
    `).all(...PROJECT_RULES.map(({ key }) => key)).map((row) => ({
      key: row.key,
      value: row.value,
      certainty: row.certainty,
      inputId: row.input_id,
      updatedRevision: row.updated_revision,
    }));
    const result = { status: "ok", rules: evaluateFacts(rows) };
    if (hasConfirmedSecurityConstraints(db)) result.hasSecurityConstraints = true;
    return result;
  } catch (error) {
    return { status: "unreadable", reason: unreadableReason(error), rules: evaluateFacts([]) };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // 只读读取已经失败时，关闭错误不替换固定分类结果。
      }
    }
  }
}

function commandValue(value, table) {
  const escaped = table ? value.replaceAll("|", "\\|") : value;
  if (!escaped.includes("`")) return `\`${escaped}\``;
  // CommonMark代码跨度：定界符须长于内容中最长的反引号串，并用空格隔开。
  const longest = Math.max(...escaped.match(/`+/gu).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence} ${escaped} ${fence}`;
}

function renderedLines(rule, config, { table = false } = {}) {
  return rule.lines.map((template) => {
    let line = template;
    for (const name of rule.params) {
      const raw = config[name];
      // 用split/join代入：String.replace会把参数里的$&、$`等当作替换模式。
      if (name === "command") {
        line = line.split("`{command}`").join(commandValue(raw, table));
      } else {
        const escaped = table ? raw.replaceAll("|", "\\|").replaceAll("`", "\\`") : raw;
        line = line.split(`{${name}}`).join(escaped);
      }
    }
    return line;
  });
}

export function renderProjectRulesLines(rules) {
  const lines = [];
  for (const item of rules) {
    if (item.state !== "on") continue;
    const rule = findProjectRule(item.id);
    if (!rule) continue;
    lines.push(`【${rule.id} ${rule.title}】`, ...renderedLines(rule, item.config));
  }
  return lines.join("\n");
}

export function renderProjectRulesInjection(rules, hasSecurityConstraints = false) {
  const lines = renderProjectRulesLines(rules);
  if (hasSecurityConstraints) {
    const reminder = "开发、测试、审查前用constraint.list核对并遵守适用的已确认安全约束；提案不生效，不启动专项复核。";
    return ["pm-skill项目规则（本项目已开启，必须遵守；来源 计划库）：", lines, reminder].filter(Boolean).join("\n");
  }
  return lines === "" ? "" : `pm-skill项目规则（本项目已开启，必须遵守；来源 计划库事实rules.*）：\n${lines}`;
}

export function renderSessionInjection(projectDir) {
  const mandatory = renderMandatoryInjection();
  if (typeof projectDir !== "string") return mandatory;
  const result = readProjectRules(projectDir);
  if (result.status === "unreadable") {
    return `${mandatory}\n\npm-skill项目规则未读取（${result.reason}）；请用rules.project-list核实`;
  }
  const projectRules = renderProjectRulesInjection(result.rules, result.hasSecurityConstraints);
  return projectRules === ""
    ? mandatory
    : `${mandatory}\n\n${projectRules}\n${PROJECT_RULES_END}`;
}

export function renderProjectRulesTable(rules) {
  const lines = ["| 项目规则 |", "| --- |"];
  let count = 0;
  for (const item of rules) {
    if (item.state !== "on") continue;
    const rule = findProjectRule(item.id);
    if (!rule) continue;
    count += 1;
    lines.push(`| ${rule.id} ${rule.title} |`);
    const body = renderedLines(rule, item.config, { table: true });
    body.forEach((line, index) => {
      const branch = index === body.length - 1 ? "└─&nbsp;" : "├─&nbsp;";
      lines.push(`| ${branch}${line} |`);
    });
  }
  return count === 0 ? "" : lines.join("\n");
}
