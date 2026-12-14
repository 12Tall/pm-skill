import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const matrix = readFileSync(join(root, ".github", "workflows", "ci-matrix.yml"), "utf8");
const release = readFileSync(join(root, ".github", "workflows", "release.yml"), "utf8");

function runBlocks(text) {
  const lines = text.split("\n");
  const blocks = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*)run:\s*\|\s*$/u.exec(lines[index]);
    if (!match) continue;
    const indent = match[1].length;
    const body = [];
    index += 1;
    while (index < lines.length && (lines[index].trim() === "" || /^\s+/u.exec(lines[index])?.[0].length > indent)) {
      body.push(lines[index]);
      index += 1;
    }
    index -= 1;
    blocks.push(body.join("\n"));
  }
  return blocks;
}

test("W1 tier选项包含targeted", () => {
  const options = /^\s{8}options:\s*\n((?:\s{10}-\s+[^\n]+\n)+)/mu.exec(matrix)?.[1] ?? "";
  assert.match(options, /^\s*-\s+targeted\s*$/mu);
});

test("W2 targeted_os与targeted_tests输入类型和默认值正确", () => {
  assert.match(matrix, /targeted_os:\s*\n(?:\s+.*\n)*?\s+type:\s*choice\s*\n(?:\s+.*\n)*?\s+default:\s*windows/mu);
  assert.match(matrix, /targeted_tests:\s*\n(?:\s+.*\n)*?\s+type:\s*string\s*\n(?:\s+.*\n)*?\s+default:\s*["']{2}/mu);
});

test("W3 targeted计划校验系统、数量、路径正则与上级目录", () => {
  assert.match(matrix, /targeted\)\s*\n[\s\S]*?ubuntu-24\.04[\s\S]*?windows-latest[\s\S]*?macos-latest/u);
  assert.match(matrix, /selected\[@\][\s\S]*?-lt 1[\s\S]*?-gt 50/u);
  assert.match(matrix, /\^test\/\[A-Za-z0-9\._\/-\]\+\\\.test\\\.js\$/u);
  assert.match(matrix, /"\$file" == \*\.\.\*/u);
  assert.match(matrix, /tests="\$\{selected\[\*\]\}"/u);
});

test("W4 所有run块不直接插入inputs", () => {
  for (const block of runBlocks(matrix)) assert.doesNotMatch(block, /\$\{\{\s*inputs\./u);
});

test("W5 targeted使用双reporter并上传files.json", () => {
  assert.match(matrix, /--test-reporter=tap --test-reporter-destination=tests\.tap/u);
  assert.match(matrix, /--test-reporter=\.\/src\/platform-reporter\.js --test-reporter-destination=files\.json/u);
  assert.match(matrix, /^\s+files\.json\s*$/mu);
  assert.match(matrix, /if \[ ! -f "\$file" \]/u);
});

test("W6 非targeted档保留原test-full suite命令", () => {
  assert.match(matrix, /else\s*\n\s*mkdir -p "\$RUNNER_TEMP\/test-full-suite"\s*\n\s*node scripts\/test-full\.js --phase suite --tap tests\.tap --keep --work "\$RUNNER_TEMP\/test-full-suite" > test-full-suite\.json 2>&1 \|\| true/u);
  assert.match(matrix, /JOURNEY_FILES\.some/u);
});

test("W7 release复用standard且未传定向输入", () => {
  assert.match(release, /uses:\s*\.\/\.github\/workflows\/ci-matrix\.yml[\s\S]*?tier:\s*standard/u);
  assert.doesNotMatch(release, /targeted_(?:os|tests)/u);
});

// —— 主智能体复核（T-130）证实的缺陷 ——

test("W8 旅程判定步骤在前一步失败后仍执行，非targeted档的旅程不会因分类失败被跳过", () => {
  const start = matrix.indexOf("- name: Decide whether journey suites are targeted");
  assert.notEqual(start, -1);
  const next = matrix.indexOf("\n      - name:", start + 1);
  const step = matrix.slice(start, next);
  assert.match(step, /\n\s+if: \$\{\{ !cancelled\(\) \}\}/u, step);
});

test("W9 定向档按目标系统分组且不取消进行中的运行；其它档不变", () => {
  const block = matrix.slice(matrix.indexOf("\nconcurrency:"), matrix.indexOf("\njobs:"));
  assert.match(block, /group: pm-skill-ci-matrix-\$\{\{ github\.event_name \}\}-\$\{\{ github\.ref \}\}-\$\{\{ inputs\.tier == 'targeted' && format\('targeted-\{0\}', inputs\.targeted_os\) \|\| 'all' \}\}/u);
  assert.match(block, /cancel-in-progress: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.tier != 'targeted' \}\}/u);
});
