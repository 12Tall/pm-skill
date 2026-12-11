import assert from "node:assert/strict";
import test from "node:test";

import { PROSE_LIMIT, findLongProse } from "../src/prose-lint.js";

function assertInvalid(operation) {
  assert.throws(operation, (error) => {
    assert.equal(error instanceof Error, true);
    assert.equal(error.code, "INVALID_ARGUMENT");
    return true;
  });
}

test("L1 validates markdown and a positive safe integer limit", () => {
  assert.equal(PROSE_LIMIT, 120);
  for (const markdown of [null, undefined, 1, {}, []]) {
    assertInvalid(() => findLongProse(markdown));
  }
  for (const limit of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]) {
    assertInvalid(() => findLongProse("text", { limit }));
  }
});

test("L2 accepts exactly limit code points and reports limit plus one", () => {
  assert.deepEqual(findLongProse("😀".repeat(5), { limit: 5 }), []);
  assert.deepEqual(findLongProse("😀".repeat(6), { limit: 5 }), [
    { line: 1, length: 6 },
  ]);
});

test("L3 ignores fences, tables, headings, quotes, HTML, images, and separators", () => {
  const long = "x".repeat(20);
  const markdown = [
    "```js",
    long,
    "```",
    "~~~",
    long,
    "~~~",
    `  | ${long}`,
    `  # ${long}`,
    `  > ${long}`,
    `  <p>${long}</p>`,
    `  ![alt](${long})`,
    `  ---${long}`,
  ].join("\n");

  assert.deepEqual(findLongProse(markdown, { limit: 5 }), []);
});

test("L3 joins trimmed prose lines without a separator and ends at structural lines", () => {
  const markdown = [
    "  ab ",
    " cd  ",
    "# boundary",
    " ef ",
    "",
    " gh ",
  ].join("\n");

  assert.deepEqual(findLongProse(markdown, { limit: 3 }), [
    { line: 1, length: 4 },
  ]);
});

test("L4 exempts paragraphs ending in ASCII or full-width question marks", () => {
  assert.deepEqual(findLongProse("abcdef?", { limit: 3 }), []);
  assert.deepEqual(findLongProse("abcdef？", { limit: 3 }), []);
  assert.deepEqual(findLongProse("abcdef!", { limit: 3 }), [
    { line: 1, length: 7 },
  ]);
});

test("L5 treats CRLF and LF as equivalent", () => {
  const lf = "ab\ncd\n\nefgh";
  const crlf = lf.replaceAll("\n", "\r\n");
  assert.deepEqual(findLongProse(crlf, { limit: 3 }), findLongProse(lf, { limit: 3 }));
});

test("L6 returns paragraph findings in ascending first-line order", () => {
  const markdown = [
    "short",
    "",
    "abcdef",
    "",
    "> boundary",
    "ghijkl",
    "",
    "mnopqr",
  ].join("\n");

  assert.deepEqual(findLongProse(markdown, { limit: 5 }), [
    { line: 3, length: 6 },
    { line: 6, length: 6 },
    { line: 8, length: 6 },
  ]);
});
