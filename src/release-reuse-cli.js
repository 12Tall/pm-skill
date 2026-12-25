#!/usr/bin/env node

import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  unlink,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./is-main.js";

const WORKFLOW_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/u;
const EVENTS = new Set(["workflow_dispatch", "push"]);
// 用.mjs：无论项目package.json的type为何，Node都按ES模块加载。
const SCRIPT_RELATIVE = ".github/pm-skill/release-reuse.mjs";
const WORKFLOW_RELATIVE = ".github/workflows/pm-skill-release-reuse.yml";
const HELP = Object.freeze({
  usage: "node src/release-reuse-cli.js template --project ROOT --workflow FILE [--job NAME]... [--event workflow_dispatch|push] [--write]",
  commands: {
    template: "template --project ROOT --workflow FILE [--job NAME]... [--event E] [--write]",
  },
});

function failure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return failure("INVALID_ARGUMENT", message);
}

async function statOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function validateJob(value) {
  if (Array.from(value).length < 1 || Array.from(value).length > 200) {
    throw invalid("--job须为1–200码点字符串");
  }
  if (/\p{Cc}/u.test(value) || value.includes("${{")) {
    throw invalid("--job不得含控制字符或模板表达式");
  }
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  if (argv[0] !== "template") throw invalid("命令须为template");
  const values = new Map();
  const jobs = [];
  const allowed = new Set(["--project", "--workflow", "--job", "--event", "--write"]);
  for (let index = 1; index < argv.length; index += 1) {
    const option = argv[index];
    if (!allowed.has(option)) throw invalid(`未知参数：${option ?? ""}`);
    if (option === "--write") {
      if (values.has(option)) throw invalid("--write只能提供一次");
      values.set(option, true);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw invalid(`${option}需要值`);
    if (option === "--job") jobs.push(value);
    else {
      if (values.has(option)) throw invalid(`${option}只能提供一次`);
      values.set(option, value);
    }
    index += 1;
  }
  if (!values.has("--project")) throw invalid("缺少--project");
  if (!values.has("--workflow")) throw invalid("缺少--workflow");
  const workflow = values.get("--workflow");
  const event = values.get("--event") ?? "workflow_dispatch";
  if (!WORKFLOW_PATTERN.test(workflow)) throw invalid("--workflow格式无效");
  if (!EVENTS.has(event)) throw invalid("--event须为workflow_dispatch或push");
  for (const job of jobs) validateJob(job);
  return {
    help: false,
    project: values.get("--project"),
    workflow,
    jobs,
    event,
    write: values.has("--write"),
  };
}

function yamlSingleQuoted(value) {
  return `'${value.split("'").join("''")}'`;
}

function renderWorkflow({ workflow, jobs, event }) {
  const jobsJson = JSON.stringify(jobs);
  return [
    "name: pm-skill release reuse",
    "",
    "on:",
    "  workflow_call:",
    "    inputs:",
    "      sha:",
    "        required: true",
    "        type: string",
    "    outputs:",
    "      reused:",
    "        value: ${{ jobs.reuse.outputs.reused }}",
    "      reused_url:",
    "        value: ${{ jobs.reuse.outputs.reused_url }}",
    "",
    "permissions: {}",
    "",
    "jobs:",
    "  reuse:",
    "    runs-on: ubuntu-latest",
    "    permissions:",
    "      contents: read",
    "      actions: read",
    "    outputs:",
    "      reused: ${{ steps.reuse.outputs.reused }}",
    "      reused_url: ${{ steps.reuse.outputs.reused_url }}",
    "    steps:",
    "      - name: Check out the release commit",
    "        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    "        continue-on-error: true",
    "        with:",
    "          ref: ${{ inputs.sha }}",
    "          persist-credentials: false",
    "          fetch-depth: 1",
    "      - name: Reuse an already verified CI run",
    "        id: reuse",
    "        shell: bash",
    "        env:",
    "          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
    "          SHA: ${{ inputs.sha }}",
    `          WORKFLOW: ${yamlSingleQuoted(workflow)}`,
    `          EVENT: ${yamlSingleQuoted(event)}`,
    `          JOBS: ${yamlSingleQuoted(jobsJson)}`,
    "        run: |",
    "          set -euo pipefail",
    "          result=''",
    "          reason='提交SHA格式无效'",
    "          if [[ \"$SHA\" =~ ^[0-9a-f]{40}$ ]]; then",
    "            if result=$(node .github/pm-skill/release-reuse.mjs --repo \"$GITHUB_REPOSITORY\" --sha \"$SHA\" --workflow \"$WORKFLOW\" --event \"$EVENT\" --jobs-json \"$JOBS\"); then",
    "              reason='未找到可复用的CI运行'",
    "            else",
    "              result=''",
    "              reason='复用脚本执行失败'",
    "            fi",
    "          fi",
    "          RESULT=\"$result\" DEFAULT_REASON=\"$reason\" node --input-type=module <<'NODE'",
    "          import { appendFileSync } from \"node:fs\";",
    "",
    "          let result;",
    "          try {",
    "            result = JSON.parse(process.env.RESULT);",
    "          } catch {",
    "            result = { verified: false, url: \"\", reason: process.env.DEFAULT_REASON };",
    "          }",
    "          if (result.verified === true) {",
    "            const url = typeof result.url === \"string\" ? result.url : \"\";",
    "            appendFileSync(process.env.GITHUB_OUTPUT, `reused=true\\nreused_url=${url}\\n`);",
    "            appendFileSync(process.env.GITHUB_STEP_SUMMARY, `复用同一提交已全绿的CI运行：${url}\\n`);",
    "          } else {",
    "            appendFileSync(process.env.GITHUB_OUTPUT, \"reused=false\\nreused_url=\\n\");",
    "            appendFileSync(process.env.GITHUB_STEP_SUMMARY, `未复用既有CI运行：${result.reason ?? process.env.DEFAULT_REASON}\\n`);",
    "          }",
    "          NODE",
    "",
  ].join("\n");
}

function renderSnippet() {
  return [
    "jobs:",
    "  reuse:",
    "    permissions:",
    "      contents: read",
    "      actions: read",
    "    uses: ./.github/workflows/pm-skill-release-reuse.yml",
    "    with:",
    "      sha: ${{ github.sha }}",
    "",
    "  test:",
    "    needs: reuse",
    "    if: ${{ !cancelled() && needs.reuse.outputs.reused != 'true' }}",
    "    # 保留原测试任务的其它字段。",
    "",
    "  publish:",
    "    needs: [reuse, test]",
    "    if: ${{ !cancelled() && (needs.test.result == 'success' || (needs.test.result == 'skipped' && needs.reuse.outputs.reused == 'true')) }}",
    "    # 保留原发布任务的其它字段。",
  ].join("\n");
}

function hash(content) {
  return createHash("sha256").update(content).digest("hex");
}

async function inspectDirectory(path, label) {
  const stat = await statOrNull(path);
  if (stat !== null && (stat.isSymbolicLink() || !stat.isDirectory())) {
    throw invalid(`${label}须为非符号链接目录`);
  }
  return stat;
}

async function inspectFile(path, expected, relativePath) {
  const stat = await statOrNull(path);
  if (stat === null) return { relativePath, path, stat, status: "absent", existing: null };
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw invalid(`${relativePath}须为非符号链接普通文件`);
  }
  const existing = await readFile(path);
  return {
    relativePath,
    path,
    stat,
    status: existing.equals(expected) ? "current" : "different",
    existing,
  };
}

async function inspectProject(project, scriptContent, workflowContent) {
  if (typeof project !== "string" || project.length === 0) {
    throw invalid("ROOT须为非符号链接目录");
  }
  const requestedRoot = resolve(process.cwd(), project);
  const rootStat = await statOrNull(requestedRoot);
  if (rootStat === null || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw invalid("ROOT须为非符号链接目录");
  }
  const root = await realpath(requestedRoot);
  const github = resolve(root, ".github");
  const pmSkill = resolve(github, "pm-skill");
  const workflows = resolve(github, "workflows");
  const githubStat = await inspectDirectory(github, ".github");
  if (githubStat !== null) {
    await inspectDirectory(pmSkill, ".github/pm-skill");
    await inspectDirectory(workflows, ".github/workflows");
  }
  const files = [
    await inspectFile(resolve(root, SCRIPT_RELATIVE), scriptContent, SCRIPT_RELATIVE),
    await inspectFile(resolve(root, WORKFLOW_RELATIVE), workflowContent, WORKFLOW_RELATIVE),
  ];
  return { root, github, pmSkill, workflows, files };
}

async function ensureDirectory(path, label) {
  await mkdir(path, { recursive: false }).catch((error) => {
    if (error?.code !== "EEXIST") throw error;
  });
  await inspectDirectory(path, label);
}

// 先完整写入临时文件，再用link发布：目标已存在时link以EEXIST失败，绝不覆盖（rename会覆盖）。
export async function writeNewFile(target, content) {
  const temporary = resolve(dirname(target), `.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o644);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = null;
    try {
      await link(temporary, target);
    } catch (error) {
      if (error?.code === "EEXIST") throw failure("CONFLICT", "目标文件在写入前已出现；未覆盖");
      throw error;
    }
  } finally {
    if (handle !== undefined && handle !== null) await handle.close().catch(() => {});
    await unlink(temporary).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
  }
}

export async function template({ project, workflow, jobs = [], event = "workflow_dispatch", write = false }) {
  const sourcePath = resolve(dirname(fileURLToPath(import.meta.url)), "release-reuse.js");
  const scriptContent = await readFile(sourcePath);
  const workflowContent = Buffer.from(renderWorkflow({ workflow, jobs, event }));
  const inspected = await inspectProject(project, scriptContent, workflowContent);
  const result = {
    project: inspected.root,
    files: inspected.files.map((file, index) => ({
      path: file.relativePath,
      status: file.status,
      bytes: index === 0 ? scriptContent.length : workflowContent.length,
      sha256: index === 0 ? hash(scriptContent) : hash(workflowContent),
    })),
    snippet: renderSnippet(),
    written: false,
  };
  if (!write) return result;
  if (inspected.files.some(({ status }) => status === "different")) {
    throw failure("CONFLICT", "目标模板已存在且内容不同；未写入任何文件");
  }

  if (await statOrNull(inspected.github) === null) await ensureDirectory(inspected.github, ".github");
  if (await statOrNull(inspected.pmSkill) === null) await ensureDirectory(inspected.pmSkill, ".github/pm-skill");
  if (await statOrNull(inspected.workflows) === null) await ensureDirectory(inspected.workflows, ".github/workflows");
  for (let index = 0; index < inspected.files.length; index += 1) {
    if (inspected.files[index].status !== "absent") continue;
    await writeNewFile(inspected.files[index].path, index === 0 ? scriptContent : workflowContent);
  }
  return { ...result, written: true };
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return HELP;
  return template(parsed);
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message = typeof error?.message === "string" && error.message.length > 0
    ? error.message
    : "操作失败";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}

const isMain = isMainModule(import.meta.url);
if (isMain) {
  try {
    process.stdout.write(`${JSON.stringify(await run(process.argv.slice(2)))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
