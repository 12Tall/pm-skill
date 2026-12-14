import assert from "node:assert/strict";
import test from "node:test";

import { checkClarification } from "../src/clarify.js";

function valid(overrides = {}) {
  return {
    facts: [{ text: "已核实", evidence: ["src/example.js"] }],
    guesses: [{ text: "可能如此", basis: "现有接口" }],
    decisions: [{ question: "是否继续？", options: ["是", "否"], recommended: "是" }],
    ...overrides,
  };
}

test("事实无证据时要求改为推测", () => {
  const result = checkClarification(valid({ facts: [{ text: "无证据", evidence: [] }] }));
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /事实缺证据，应改为推测/u);
});

test("推测缺依据时拒绝", () => {
  const result = checkClarification(valid({ guesses: [{ text: "猜测", basis: "" }] }));
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /basis不能为空/u);
});

test("选项数量与建议归属均校验", () => {
  const tooFew = checkClarification(valid({
    decisions: [{ question: "选？", options: ["一项"] }],
  }));
  assert.match(tooFew.errors.join("\n"), /2–4/u);

  const outside = checkClarification(valid({
    decisions: [{ question: "选？", options: ["甲", "乙"], recommended: "丙" }],
  }));
  assert.match(outside.errors.join("\n"), /recommended须在options中/u);
});

test("输出三表并压平换行、转义竖线、截断长单元格", () => {
  const long = "长".repeat(140);
  const result = checkClarification(valid({
    facts: [{ text: `第一行\n第二行|${long}`, evidence: ["node --test"] }],
  }));
  assert.equal(result.ok, true);
  assert.match(result.markdown, /## 已核实事实/u);
  assert.match(result.markdown, /## 推测/u);
  assert.match(result.markdown, /## 待你决定/u);
  assert.match(result.markdown, /第一行 ↵ 第二行\\\|/u);
  assert.match(result.markdown, /…/u);

  for (const line of result.markdown.split("\n").filter((row) => row.startsWith("| "))) {
    const cells = line.slice(2, -2).split(" | ");
    for (const cell of cells) assert.ok([...cell].length <= 120, cell);
  }
});
