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
  };
  for (const feature of parsed.features) {
    assert.equal(typeof feature.id, "string");
    assert.equal(typeof feature.description, "string");
    assert.equal(typeof feature.skipReason, "string");
    assert.deepEqual(feature.platforms, expected[feature.id]?.platforms);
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
