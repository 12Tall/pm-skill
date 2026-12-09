import assert from "node:assert/strict";
import test from "node:test";
import { boundDiff } from "../src/evolve.js";

function section(path, body = "+value\n") {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n${body}`;
}

function file(path) {
  return { path, added: 1, deleted: 0 };
}

test("boundDiff skips an oversized section and continues with later sections", () => {
  const large = section("large.txt", `+${"x".repeat(200)}\n`);
  const small = section("small.txt");
  const budgetBytes = Buffer.byteLength(small);
  assert.deepEqual(boundDiff({ diff: large + small, files: [file("large.txt"), file("small.txt")], budgetBytes }), {
    text: small,
    included: ["small.txt"],
    omitted: ["large.txt"],
  });
});

test("boundDiff includes a section exactly equal to the byte budget", () => {
  const diff = section("equal.txt");
  assert.deepEqual(boundDiff({ diff, files: [file("equal.txt")], budgetBytes: Buffer.byteLength(diff) }), {
    text: diff,
    included: ["equal.txt"],
    omitted: [],
  });
});

test("boundDiff drops preamble and omits every file when section count differs", () => {
  const diff = `warning\n${section("one.txt")}`;
  assert.deepEqual(boundDiff({ diff, files: [file("one.txt"), file("two.txt")], budgetBytes: 10000 }), {
    text: "",
    included: [],
    omitted: ["one.txt", "two.txt"],
  });
});

test("boundDiff measures multibyte section content as UTF-8 bytes", () => {
  const diff = section("unicode.txt", "+界\n");
  assert.deepEqual(boundDiff({ diff, files: [file("unicode.txt")], budgetBytes: Buffer.byteLength(diff) - 1 }), {
    text: "",
    included: [],
    omitted: ["unicode.txt"],
  });
});

test("boundDiff accepts nonnegative integer metadata beyond the safe integer range", () => {
  assert.deepEqual(
    boundDiff({
      diff: "",
      files: [{ path: "large-count.txt", added: 2 ** 53, deleted: 0 }],
      budgetBytes: 0,
    }),
    { text: "", included: [], omitted: ["large-count.txt"] },
  );
});

test("boundDiff accepts binary file metadata", () => {
  const diff = section("image.bin", "Binary files /dev/null and b/image.bin differ\n");
  assert.deepEqual(
    boundDiff({
      diff,
      files: [{ path: "image.bin", added: null, deleted: null }],
      budgetBytes: Buffer.byteLength(diff),
    }),
    { text: diff, included: ["image.bin"], omitted: [] },
  );
});

for (const [name, value] of [
  ["non-object options", null],
  ["non-string diff", { diff: 1, files: [], budgetBytes: 0 }],
  ["sparse files", { diff: "", files: Array(1), budgetBytes: 0 }],
  ["negative budget", { diff: "", files: [], budgetBytes: -1 }],
  ["unsafe budget", { diff: "", files: [], budgetBytes: Number.MAX_SAFE_INTEGER + 1 }],
  ["missing file key", { diff: "", files: [{ path: "a", added: 0 }], budgetBytes: 0 }],
  ["mixed binary counts", { diff: "", files: [{ path: "a", added: null, deleted: 0 }], budgetBytes: 0 }],
]) {
  test(`boundDiff rejects ${name}`, () => {
    assert.throws(() => boundDiff(value), { code: "INVALID_ARGUMENT" });
  });
}
