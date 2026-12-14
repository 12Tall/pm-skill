import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const releasePath = join(root, ".github", "workflows", "release.yml");
const matrixPath = join(root, ".github", "workflows", "ci-matrix.yml");

function releaseWorkflow() {
  return readFileSync(releasePath, "utf8");
}

function matrixWorkflow() {
  return readFileSync(matrixPath, "utf8");
}

function jobBlock(text, name, nextName = null) {
  const start = text.indexOf(`  ${name}:\n`);
  assert.notEqual(start, -1, `job not found: ${name}`);
  const end = nextName === null ? text.length : text.indexOf(`  ${nextName}:\n`, start + 1);
  assert.notEqual(end, -1, `job not found: ${nextName}`);
  return text.slice(start, end);
}

test("W1 CI matrix supports dispatch and reusable standard-tier calls", () => {
  const text = matrixWorkflow();
  assert.match(text, /^on:\s*\n\s+workflow_dispatch:/m);
  assert.match(text, /^\s+workflow_call:\s*\n\s+inputs:\s*\n\s+tier:\s*\n(?:\s+.*\n)*?\s+type:\s*string\s*\n(?:\s+.*\n)*?\s+default:\s*standard/m);
  assert.match(text, /TIER:\s*\$\{\{\s*inputs\.tier\s*\}\}/);
});

test("W2 release trigger, empty top permissions, and per-tag concurrency are fixed", () => {
  const text = releaseWorkflow();
  assert.match(text, /^on:\s*\n\s+push:\s*\n\s+tags:\s*\n\s+-\s+["']v\*\.\*\.\*["']\s*$/m);
  assert.match(text, /^permissions:\s*\{\}\s*$/m);
  assert.match(text, /concurrency:\s*\n\s+group:\s*[^\n]*github\.ref[^\n]*\n\s+cancel-in-progress:\s*false/);
});

test("W3 verify validates the formal tag, main ancestry, version, and previous tag", () => {
  const text = releaseWorkflow();
  const verify = jobBlock(text, "verify", "test");
  assert.match(verify, /permissions:\s*\n\s+contents:\s*read/);
  assert.match(verify, /\^v\(0\|\[1-9\]\[0-9\]\*\)\\\.\(0\|\[1-9\]\[0-9\]\*\)\\\.\(0\|\[1-9\]\[0-9\]\*\)\$/);
  assert.match(verify, /merge-base\s+--is-ancestor[^\n]*origin\/main/);
  assert.match(verify, /package\.json/);
  assert.match(verify, /version/);
  assert.match(verify, /previous/);
  assert.match(verify, /highest|sort|compare/i);
  assert.match(verify, /printf[^\n]*sha=%s/);
  assert.match(verify, /printf[^\n]*previous=%s/);
  assert.match(verify, /GITHUB_OUTPUT/);
});

test("W4 test reuses the CI matrix only when no verified run was found", () => {
  const text = releaseWorkflow();
  const reused = jobBlock(text, "test", "publish");
  assert.match(reused, /needs:\s*verify/);
  assert.match(reused, /if:\s*needs\.verify\.outputs\.reused != 'true'/);
  assert.match(reused, /uses:\s*\.\/\.github\/workflows\/ci-matrix\.yml/);
  assert.match(reused, /tier:\s*standard/);
  assert.match(reused, /permissions:\s*\n\s+contents:\s*read/);
});

test("W5 publish never overwrites and keeps draft through downloaded verification", () => {
  const text = releaseWorkflow();
  const publish = jobBlock(text, "publish");
  assert.match(publish, /needs:\s*\[verify,\s*test\]/);
  assert.ok(publish.includes("if: ${{ !cancelled() && needs.verify.result == 'success' && (needs.test.result == 'success' || (needs.test.result == 'skipped' && needs.verify.outputs.reused == 'true')) }}"));
  assert.match(publish, /permissions:\s*\n\s+contents:\s*write/);
  assert.match(publish, /releases\?per_page=100/);
  assert.match(publish, /matching-refs\/tags\//);
  assert.match(publish, /manual handling|already exists|conflict/i);
  assert.doesNotMatch(publish, /gh\s+release\s+(?:delete|upload)/);

  assert.match(publish, /nightly\.js\s+pack[^\n]*--ref[^\n]*--previous/);
  assert.match(publish, /docs\/releases\/\$\{?TAG\}?\.md/);
  assert.match(publish, /release-notes\.js[^\n]*--from[^\n]*--to[^\n]*--tag/);
  assert.match(publish, /gh\s+release\s+create[^\n]*\$TAG/);
  assert.match(publish, /--verify-tag/);
  assert.match(publish, /--draft/);
  assert.match(publish, /--title\s+"pm-skill \$TAG"/);
  for (const asset of [
    ".tar.gz",
    "manifest.json",
    "NOTES.md",
    "plan.html",
    "gantt.html",
    "SHA256SUMS",
  ]) {
    assert.match(publish, new RegExp(asset.replaceAll(".", "\\.")));
  }

  const create = publish.indexOf("gh release create");
  const createEnd = publish.indexOf("download_dir=", create);
  const createBlock = publish.slice(create, createEnd);
  const notesAsset = createBlock.indexOf('"$package_dir/NOTES.md"');
  const planAsset = createBlock.indexOf('"$package_dir/plan.html"');
  const ganttAsset = createBlock.indexOf('"$package_dir/gantt.html"');
  const sumsAsset = createBlock.indexOf('"$package_dir/SHA256SUMS"');
  assert.ok(notesAsset < planAsset && planAsset < ganttAsset && ganttAsset < sumsAsset);
  const download = publish.indexOf("gh release download");
  const checksum = publish.indexOf("sha256sum -c SHA256SUMS");
  const verify = publish.indexOf("nightly.js verify", download);
  const publicRelease = publish.indexOf("gh release edit");
  assert.ok(create < download && download < checksum && checksum < verify && verify < publicRelease);
  assert.match(publish, /nightly\.js\s+verify[^\n]*--commit[^\n]*\$SHA/);
  assert.match(publish, /gh\s+release\s+edit[^\n]*--draft=false[^\n]*--latest/);
});

test("W7 verify has exact read permissions, exports reuse results, and calls the reuse CLI safely", () => {
  const verify = jobBlock(releaseWorkflow(), "verify", "test");
  const permissions = /permissions:\s*\n((?:\s{6}[^\n]+\n)+)/m.exec(verify)?.[1] ?? "";
  assert.deepEqual(
    [...permissions.matchAll(/^\s+([a-z]+):\s*([^\s]+)\s*$/gm)].map((match) => match.slice(1)),
    [["contents", "read"], ["actions", "read"]],
  );
  assert.match(verify, /reused:\s*\$\{\{ steps\.reuse\.outputs\.reused \}\}/);
  assert.match(verify, /reused_url:\s*\$\{\{ steps\.reuse\.outputs\.reused_url \}\}/);
  assert.match(verify, /id:\s*reuse/);
  assert.match(verify, /GH_TOKEN:\s*\$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  assert.match(verify, /SHA:\s*\$\{\{ steps\.verify\.outputs\.sha \}\}/);
  assert.match(verify, /node scripts\/release-reuse\.js --repo "\$GITHUB_REPOSITORY" --sha "\$SHA"/);
  assert.match(verify, /GITHUB_OUTPUT/);
  assert.match(verify, /GITHUB_STEP_SUMMARY/);
});

test("W6 actions are pinned, checkout credentials are disabled, and token use is narrow", () => {
  const release = releaseWorkflow();
  const matrix = matrixWorkflow();
  const uses = [...`${release}\n${matrix}`.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)\s*$/gm)]
    .map((match) => match[1])
    .filter((value) => !value.startsWith("./"));
  assert.ok(uses.length > 0);
  for (const action of uses) assert.match(action, /^[^@]+@[0-9a-f]{40}$/i);
  assert.ok((release.match(/persist-credentials:\s*false/g) ?? []).length >= 2);
  const secrets = [...release.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(secrets)], ["GITHUB_TOKEN"]);
  assert.doesNotMatch(release, /\b(?:password|private[_-]?key|api[_-]?key)\b/i);
});

test("W9 平台tier各自只含该平台两个Node且阻断", () => {
  const text = matrixWorkflow();
  const tierMatrix = (tier) => {
    const match = new RegExp(`^\\s*${tier}\\)\\s*\\n\\s*matrix='([^']*)'`, "m").exec(text);
    assert.ok(match, `${tier} matrix is missing`);
    return JSON.parse(match[1]).include;
  };
  const expected = {
    ubuntu: [
      { os: "ubuntu-24.04", node: "22.13.0", advisory: false },
      { os: "ubuntu-24.04", node: "26.13.1", advisory: false },
    ],
    windows: [
      { os: "windows-latest", node: "22.13.0", advisory: false },
      { os: "windows-latest", node: "26.13.1", advisory: false },
    ],
    macos: [
      { os: "macos-latest", node: "22.13.0", advisory: false },
      { os: "macos-latest", node: "26.13.1", advisory: false },
    ],
  };
  for (const [tier, include] of Object.entries(expected)) {
    assert.deepEqual(tierMatrix(tier), include);
  }

  const options = /^\s{8}options:\s*\n((?:\s{10}-\s+[^\n]+\n)+)/m.exec(text)?.[1] ?? "";
  assert.deepEqual(
    [...options.matchAll(/^\s*-\s+(\S+)\s*$/gm)].map((match) => match[1]),
    ["quick", "standard", "full", "ubuntu", "windows", "macos", "targeted"],
  );
});

test("W2b a release's reusable CI call is never cancelled by manual CI runs or other releases", () => {
  const ci = readFileSync(join(root, ".github", "workflows", "ci-matrix.yml"), "utf8");
  const block = /^concurrency:\n((?:  .*\n)+)/m.exec(ci)?.[1] ?? "";
  assert.match(block, /group: .*\$\{\{ github\.event_name \}\}.*\$\{\{ github\.ref \}\}/);
  // 复用调用的event_name不是workflow_dispatch，故不取消；定向档另按系统分组（见ci-matrix-targeted W9）。
  assert.match(block, /cancel-in-progress: \$\{\{ github\.event_name == 'workflow_dispatch'(?: && inputs\.tier != 'targeted')? \}\}/);
  assert.doesNotMatch(block, /cancel-in-progress: true/);
});
