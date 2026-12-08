import { TASK_KINDS } from "./task-models.js";

export const KIND_KEYWORDS = Object.freeze({
  understand: Object.freeze([
    "调研",
    "了解",
    "分析",
    "research",
    "investigate",
    "analyze",
  ]),
  design: Object.freeze(["设计", "design"]),
  plan: Object.freeze(["规划", "拆分", "plan"]),
  write: Object.freeze([
    "实现",
    "开发",
    "编写",
    "修复",
    "重构",
    "implement",
    "write",
    "fix",
    "refactor",
    "feature",
    "bug",
  ]),
  test: Object.freeze(["测试", "test"]),
  review: Object.freeze(["审查", "复核", "review"]),
  conclude: Object.freeze(["总结", "结论", "summarize", "conclude"]),
  confirm: Object.freeze(["验收", "确认", "confirm", "accept"]),
});

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function asciiWordCode(code) {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    code === 95 ||
    (code >= 97 && code <= 122)
  );
}

function foldedAsciiCode(code) {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function englishKeywordMatches(value, keyword) {
  const lastStart = value.length - keyword.length;
  for (let start = 0; start <= lastStart; start += 1) {
    let equal = true;
    for (let offset = 0; offset < keyword.length; offset += 1) {
      if (
        foldedAsciiCode(value.charCodeAt(start + offset)) !==
        keyword.charCodeAt(offset)
      ) {
        equal = false;
        break;
      }
    }
    if (!equal) continue;

    const before = start === 0 ? -1 : value.charCodeAt(start - 1);
    const afterIndex = start + keyword.length;
    const after = afterIndex === value.length ? -1 : value.charCodeAt(afterIndex);
    if (!asciiWordCode(before) && !asciiWordCode(after)) return true;
  }
  return false;
}

function keywordMatches(value, keyword) {
  return keyword.charCodeAt(0) <= 127
    ? englishKeywordMatches(value, keyword)
    : value.includes(keyword);
}

function collectMatches(value, field) {
  const matches = [];
  for (const kind of TASK_KINDS) {
    for (const keyword of KIND_KEYWORDS[kind]) {
      if (keywordMatches(value, keyword)) {
        matches.push({ kind, keyword, field });
      }
    }
  }
  return matches;
}

export function suggestKind(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("kind suggestion input must be an object");
  }
  const { title, category } = value;
  if (typeof title !== "string" || typeof category !== "string") {
    throw invalid("kind suggestion fields must be strings");
  }

  const titleMatches = collectMatches(title, "title");
  const matches =
    titleMatches.length > 0 ? titleMatches : collectMatches(category, "category");
  const candidates = [];
  for (const match of matches) {
    if (candidates.at(-1) !== match.kind) candidates.push(match.kind);
  }
  return {
    suggestion: candidates.length === 1 ? candidates[0] : null,
    candidates,
    matches,
  };
}
