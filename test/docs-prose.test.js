import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { findLongProse } from "../src/prose-lint.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const baselinePath = fileURLToPath(
  new URL("./fixtures/prose-baseline.json", import.meta.url),
);

function proseScope() {
  const docs = readdirSync(join(repositoryRoot, "docs"), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => `docs/${entry.name}`);
  const gitDocs = readdirSync(join(repositoryRoot, "docs", "git"), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => `docs/git/${entry.name}`);
  const roles = readdirSync(join(repositoryRoot, "roles"), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => `roles/${entry.name}`);
  return [
    "README.md",
    "SKILL.md",
    "AGENTS.md",
    ...docs,
    ...gitDocs,
    ...roles,
  ].sort();
}

function readBaseline() {
  return JSON.parse(readFileSync(baselinePath, "utf8"));
}

test("D1-D2 prose scope and baseline have the closed sorted format", () => {
  const scope = proseScope();
  assert.deepEqual(scope.slice(0, 3), ["AGENTS.md", "README.md", "SKILL.md"]);

  const baseline = readBaseline();
  assert.equal(
    baseline !== null && typeof baseline === "object" && !Array.isArray(baseline),
    true,
  );
  const keys = Object.keys(baseline);
  assert.deepEqual(keys, [...keys].sort(), "baseline keys must be sorted");
  for (const path of keys) {
    assert.equal(
      Number.isSafeInteger(baseline[path]) && baseline[path] > 0,
      true,
      `${path} baseline must be a positive safe integer`,
    );
  }
});

test("D3-D5 repository prose counts may only ratchet downward", () => {
  const scope = proseScope();
  const scopeSet = new Set(scope);
  const baseline = readBaseline();
  const stale = Object.keys(baseline).filter((path) => !scopeSet.has(path));
  assert.deepEqual(
    stale,
    [],
    `baseline contains missing or out-of-scope files: ${stale.join(", ")}`,
  );

  const increases = [];
  const decreases = [];
  for (const path of scope) {
    const markdown = readFileSync(join(repositoryRoot, path), "utf8");
    const findings = findLongProse(markdown);
    const expected = baseline[path] ?? 0;
    if (findings.length > expected) {
      increases.push(
        ...findings.map(({ line, length }) => `${path}:${line}:${length}`),
      );
    } else if (findings.length < expected) {
      decreases.push(
        `${path}: lower baseline from ${expected} to ${findings.length}`,
      );
    }
  }

  const messages = [];
  if (increases.length > 0) {
    messages.push(`long prose exceeds baseline:\n${increases.join("\n")}`);
  }
  if (decreases.length > 0) {
    messages.push(`baseline must ratchet down:\n${decreases.join("\n")}`);
  }
  assert.deepEqual(messages, [], messages.join("\n\n"));
});
