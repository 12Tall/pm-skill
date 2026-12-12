#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const ISSUE_RULES = [
  {
    label: "bug",
    english: ["bug", "error", "crash", "fail", "broken", "exception"],
    chinese: ["报错", "错误", "失败", "崩溃", "异常"],
  },
  {
    label: "documentation",
    english: ["doc", "docs", "readme", "typo"],
    chinese: ["文档", "说明"],
  },
  {
    label: "question",
    english: ["question", "how to", "how do", "why"],
    chinese: ["如何", "怎么", "为什么"],
  },
  {
    label: "enhancement",
    english: ["feature", "request", "add", "support"],
    chinese: ["希望", "支持", "新增", "功能"],
  },
];

function containsEnglish(text, keyword) {
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll(" ", "\\s+");
  return new RegExp(`(?:^|[^a-z])${escaped}(?=$|[^a-z])`, "i").test(text);
}

function issueLabelIn(text, { title = false } = {}) {
  const value = String(text ?? "");
  for (const rule of ISSUE_RULES) {
    if (rule.english.some((keyword) => containsEnglish(value, keyword))) return rule.label;
    if (rule.chinese.some((keyword) => value.includes(keyword))) return rule.label;
    if (title && rule.label === "question" && /(?:吗？|？)\s*$/u.test(value)) return rule.label;
  }
  return null;
}

export function labelFor({ kind, title, body }) {
  if (kind === "pr") {
    const match = /^(feat|fix|docs)(?:\([^\r\n()]+\))?!?:/u.exec(String(title ?? ""));
    if (!match) return null;
    return {
      feat: "enhancement",
      fix: "bug",
      docs: "documentation",
    }[match[1]];
  }
  if (kind !== "issue") return null;
  return issueLabelIn(title, { title: true }) ?? issueLabelIn(body);
}

function eventResult(payload) {
  if (payload?.issue) {
    return {
      number: payload.issue.number,
      kind: "issue",
      label: labelFor({ kind: "issue", title: payload.issue.title, body: payload.issue.body }),
    };
  }
  if (payload?.pull_request) {
    return {
      number: payload.pull_request.number,
      kind: "pr",
      label: labelFor({ kind: "pr", title: payload.pull_request.title, body: payload.pull_request.body }),
    };
  }
  throw new Error("event must contain issue or pull_request");
}

function main(argv) {
  if (argv.length !== 2 || argv[0] !== "--event") {
    throw new Error("usage: node scripts/label-rules.js --event FILE");
  }
  const payload = JSON.parse(readFileSync(argv[1], "utf8"));
  process.stdout.write(`${JSON.stringify(eventResult(payload))}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
