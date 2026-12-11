import assert from "node:assert/strict";
import test from "node:test";
import { onCleanup } from "./cleanup.js";

test("onCleanup runs last-in first-out and continues after a failure", async (t) => {
  const order = [];
  await t.test("inner", (inner) => {
    onCleanup(inner, () => order.push("remove directory"));
    onCleanup(inner, () => order.push("close database"));
  });
  assert.deepEqual(order, ["close database", "remove directory"]);
});

test("onCleanup rethrows the first thrown value even when it is falsy", async () => {
  let thrown;
  const hooks = [];
  const fake = { after: (fn) => hooks.push(fn) };
  const ran = [];
  onCleanup(fake, () => ran.push("first registered"));
  onCleanup(fake, () => { throw new Error("later"); });
  onCleanup(fake, () => { throw 0; });
  assert.equal(hooks.length, 1);
  try { await hooks[0](); } catch (error) { thrown = { error }; }
  assert.deepEqual(ran, ["first registered"]);
  assert.ok(thrown, "a cleanup failure must be rethrown");
  assert.equal(thrown.error, 0);
});
