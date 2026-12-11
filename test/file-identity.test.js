import assert from "node:assert/strict";
import test from "node:test";
import { sameFileIdentity } from "../src/file-identity.js";

test("same dev and ino match; a different ino never matches", () => {
  assert.equal(sameFileIdentity({ dev: 5n, ino: 9n }, { dev: 5n, ino: 9n }), true);
  assert.equal(sameFileIdentity({ dev: 5, ino: 9 }, { dev: 5, ino: 9 }), true);
  assert.equal(sameFileIdentity({ dev: 5n, ino: 9n }, { dev: 5n, ino: 8n }), false);
});

test("a different non-zero dev never matches", () => {
  assert.equal(sameFileIdentity({ dev: 5n, ino: 9n }, { dev: 6n, ino: 9n }), false);
});

test("a zero dev (Node 22 lstat on Windows) falls back to ino only on win32", () => {
  const expected = process.platform === "win32";
  assert.equal(sameFileIdentity({ dev: 0n, ino: 9n }, { dev: 1289416398n, ino: 9n }), expected);
  assert.equal(sameFileIdentity({ dev: 1289416398, ino: 9 }, { dev: 0, ino: 9 }), expected);
  assert.equal(sameFileIdentity({ dev: 0n, ino: 9n }, { dev: 7n, ino: 8n }), false);
});
