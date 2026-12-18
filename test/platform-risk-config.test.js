import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import { readPlatformRiskConfig } from "../src/platform-risk.js";
import { JOURNEY_FILES } from "../scripts/test-full.js";

const ROOT = resolve(import.meta.dirname, "..");
const CONFIG = "scripts/platform-risk.config.json";
const CAPABILITIES = "test/fixtures/platform-capabilities.json";

function readJson(path) {
  return JSON.parse(readFileSync(resolve(ROOT, path), "utf8"));
}

test("C1 本仓库平台风险配置可读取，旅程与选测正则和测试入口一致", () => {
  const config = readPlatformRiskConfig(CONFIG, { cwd: ROOT });
  assert.deepEqual(config.orchestration, [
    "scripts/test-full.js",
    "scripts/test-affected.js",
    "src/affected-tests.js",
    ".github/workflows/ci-matrix.yml",
    "package.json",
  ]);
  assert.deepEqual(config.journeys, JOURNEY_FILES);
  assert.equal(config.testPattern?.source, /^test\/.+\.test\.js$/u.source);
  assert.deepEqual(config.alwaysRun, []);
});

test("C2 能力清单格式合法，skipReason只取自对应测试源码的真实跳过原因", () => {
  const parsed = readJson(CAPABILITIES);
  assert.ok(Array.isArray(parsed.features));
  assert.ok(parsed.features.length >= 2);
  const expected = {
    "runtime-pause-resume": {
      platforms: { linux: "supported", windows: "unsupported", macos: "unsupported" },
      reasons: [
        ["test/cgroup-freeze-acceptance.test.js", "cgroup v2 is Linux-only"],
        ["test/cgroup-freeze.test.js", "cgroup v2 is Linux-only; other platforms report CGROUP_UNAVAILABLE first"],
        ["test/cgroup-freeze.test.js", "Linux only"],
        ["test/cgroup-freeze-acceptance.test.js", "requires Linux delegated cgroup v2 via PM_CGROUP_TEST_ROOT"],
        ["test/cgroup-freeze.test.js", "no writable delegated cgroup v2 directory; set PM_CGROUP_TEST_ROOT"],
        ["test/pause-more-acceptance.test.js", "bubblewrap unavailable: bwrap was not found in PATH"],
        ["test/headless.test.js", "bubblewrap probe failed: executable unavailable"],
      ],
      runtime: [
        [
          "test/pause-more-acceptance.test.js",
          "pi+bwrap pause requires Linux; current platform is ${process.platform}",
          "pi+bwrap pause requires Linux; current platform is win32",
        ],
        [
          "test/pause-more-acceptance.test.js",
          "bubblewrap probe failed: ${detail}",
          "bubblewrap probe failed: namespace unavailable",
        ],
        [
          "test/headless.test.js",
          "bubblewrap probe failed with status ${String(probe.status)}",
          "bubblewrap probe failed with status 1",
        ],
      ],
    },
    "host-guard-hooks": {
      platforms: { linux: "supported", windows: "unsupported", macos: "supported" },
      reasons: [["test/host-check.test.js", "守卫按设计不支持Windows（hooks返回UNSUPPORTED_PLATFORM）"]],
    },
    "windows-guard-unknown": {
      platforms: { linux: "unsupported", windows: "supported", macos: "unsupported" },
      reasons: [["test/host-check.test.js", "仅在Windows上运行"]],
      scope: {
        testFile: "test/host-check.test.js",
        testName: "H19 Windows 上守卫不支持时 Claude Code 与 Antigravity 各项均为 unknown",
      },
    },
    // 以下四项来自Windows定向运行中“无原因跳过”的补充；原因字面量写在各测试的skip选项里。
    "unprivileged-symlink": {
      platforms: { linux: "supported", windows: "unsupported", macos: "supported" },
      reasons: [
        ["test/delivery.test.js", "Windows创建符号链接需要特权"],
        ["test/test-cache.test.js", "Windows创建符号链接需要特权"],
        ["test/release-reuse-generic.test.js", "Windows创建符号链接需要特权"],
        ["test/state-dir.test.js", "Windows创建符号链接需要特权"],
      ],
    },
    "posix-filename-chars": {
      platforms: { linux: "supported", windows: "unsupported", macos: "supported" },
      reasons: [
        ["test/host-check.test.js", "POSIX 目录名含反斜杠"],
        ["test/task-branch.test.js", "Windows文件名不能含反斜杠或引号"],
        ["test/state-dir.test.js", "Windows文件名不能含反斜杠或引号"],
        ["test/platform-risk.test.js", "Windows文件名不能含反斜杠或引号"],
      ],
    },
    "posix-filename-wildcard": {
      platforms: { linux: "supported", windows: "unsupported", macos: "supported" },
      reasons: [["test/hacker-logic-review.test.js", "Windows文件名不能含星号"]],
    },
    "posix-mode-bits": {
      platforms: { linux: "supported", windows: "unsupported", macos: "supported" },
      reasons: [
        ["test/check-templates.test.js", "Windows没有POSIX权限位"],
        ["test/progress-file-acceptance.test.js", "Windows没有POSIX权限位"],
      ],
    },
    "release-reuse-job-runner": {
      platforms: { linux: "supported", windows: "unsupported", macos: "supported" },
      reasons: [["test/release-reuse-generic.test.js", "复用作业固定在ubuntu-latest运行，Windows不执行其run块"]],
    },
  };
  for (const feature of parsed.features) {
    assert.equal(typeof feature.id, "string");
    assert.equal(typeof feature.description, "string");
    assert.equal(typeof feature.skipReason, "string");
    assert.deepEqual(feature.platforms, expected[feature.id]?.platforms);
    assert.equal("testFile" in feature, "testName" in feature, `${feature.id}的范围字段须成对`);
    if ("testFile" in feature) {
      assert.equal(typeof feature.testFile, "string");
      assert.equal(typeof feature.testName, "string");
      assert.ok(feature.testFile.length > 0, `${feature.id}.testFile不能为空`);
      assert.ok(feature.testName.length > 0, `${feature.id}.testName不能为空`);
      assert.deepEqual(
        { testFile: feature.testFile, testName: feature.testName },
        expected[feature.id]?.scope,
      );
      const source = readFileSync(resolve(ROOT, feature.testFile), "utf8");
      assert.ok(source.includes(feature.testName), `${feature.testFile}缺少完整用例名：${feature.testName}`);
    } else {
      assert.equal(expected[feature.id]?.scope, undefined);
    }
    const pattern = new RegExp(feature.skipReason, "u");
    for (const [file, reason] of expected[feature.id]?.reasons ?? []) {
      const source = readFileSync(resolve(ROOT, file), "utf8");
      assert.ok(source.includes(reason), `${file}缺少跳过原因：${reason}`);
      assert.match(reason, pattern);
    }
    for (const [file, sourceReason, sample] of expected[feature.id]?.runtime ?? []) {
      const source = readFileSync(resolve(ROOT, file), "utf8");
      assert.ok(source.includes(sourceReason), `${file}缺少运行时跳过原因：${sourceReason}`);
      assert.match(sample, pattern);
    }
  }
  assert.deepEqual(new Set(parsed.features.map(({ id }) => id)), new Set(Object.keys(expected)));
});
