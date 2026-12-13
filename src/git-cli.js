import { TextDecoder } from "node:util";
import { fileURLToPath } from "node:url";
import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import { evaluateMergeGate, summarizeChecks } from "./git-gate.js";
import { planIssueIntake } from "./issue-intake.js";
import { releasePages } from "./release-pages.js";
import { prepareSqliteCli } from "./sqlite-cli.js";

const COMMANDS = ["checks", "merge-gate", "release-pages", "issue-intake"];
const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_ISSUE_INPUT_BYTES = 8 * 1024 * 1024;

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function helpPayload() {
  return {
    usage:
      "node src/git-cli.js <checks|merge-gate> < stdin.json\nnode src/git-cli.js release-pages --repo ROOT [--html-dir DIR] [--write]\nnode src/git-cli.js issue-intake --project ROOT --repo OWNER/REPO --allow LOGIN [--allow LOGIN ...] [--label NAME] [--parent ID] < ISSUES_JSON",
    commands: {
      checks: "checks < CHECKS_JSON",
      "merge-gate": "merge-gate < GATE_JSON",
      "release-pages": "release-pages --repo ROOT [--html-dir DIR] [--write]",
      "issue-intake": "issue-intake --project ROOT --repo OWNER/REPO --allow LOGIN [--allow LOGIN ...] [--label NAME] [--parent ID] < ISSUES_JSON",
    },
  };
}

function parseReleasePages(argv) {
  const options = {};
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (!new Set(["--repo", "--html-dir", "--write"]).has(option)) {
      throw invalid(unknownOptionMessage(["repo", "html-dir", "write"]));
    }
    if (seen.has(option)) throw invalid("duplicate option");
    seen.add(option);
    if (option === "--write") {
      options.write = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    options[option.slice(2)] = value;
    index += 1;
  }
  if (!Object.hasOwn(options, "repo")) {
    throw invalid(missingOptionMessage(["repo"]));
  }
  return { command: "release-pages", options };
}

function parseIssueIntake(argv) {
  const options = { allow: [] };
  const seen = new Set();
  const allowed = new Set(["--project", "--repo", "--allow", "--label", "--parent"]);
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (!allowed.has(option)) {
      throw invalid(unknownOptionMessage(["project", "repo", "allow", "label", "parent"]));
    }
    if (option !== "--allow" && seen.has(option)) throw invalid("duplicate option");
    seen.add(option);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    if (option === "--allow") options.allow.push(value);
    else options[option.slice(2)] = value;
    index += 1;
  }
  const missing = ["project", "repo"].filter((name) => !Object.hasOwn(options, name));
  if (options.allow.length === 0) missing.push("allow");
  if (missing.length > 0) throw invalid(missingOptionMessage(missing));
  return { command: "issue-intake", options };
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  if (argv.length === 0) throw invalid("a command is required");
  if (!COMMANDS.includes(argv[0])) {
    throw invalid(unknownCommandMessage(COMMANDS));
  }
  if (argv[0] === "release-pages") return parseReleasePages(argv.slice(1));
  if (argv[0] === "issue-intake") return parseIssueIntake(argv.slice(1));
  if (argv.length > 1) throw invalid("unexpected argument");
  return { command: argv[0] };
}

async function readStdin(limit = MAX_INPUT_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > limit) {
      throw invalid(`stdin exceeds ${limit === MAX_ISSUE_INPUT_BYTES ? "8" : "1"} MiB`);
    }
    chunks.push(buffer);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw invalid("stdin must be UTF-8");
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw invalid("stdin must contain valid JSON");
  }
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  if (parsed.command === "release-pages") {
    return releasePages({
      repo: parsed.options.repo,
      htmlDir: parsed.options["html-dir"],
      write: parsed.options.write ?? false,
    });
  }
  if (parsed.command === "issue-intake") {
    const input = parseJson(await readStdin(MAX_ISSUE_INPUT_BYTES));
    prepareSqliteCli();
    const { ProjectStore } = await import("./project-store.js");
    const store = new ProjectStore(parsed.options.project);
    try {
      return planIssueIntake({
        issues: input,
        repo: parsed.options.repo,
        allow: parsed.options.allow,
        label: parsed.options.label,
        parentId: parsed.options.parent ?? null,
        store,
      });
    } finally {
      store.close();
    }
  }
  const input = parseJson(await readStdin());
  return parsed.command === "checks"
    ? summarizeChecks(input)
    : evaluateMergeGate(input);
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message =
    typeof error?.message === "string" && error.message.length > 0
      ? error.message
      : "operation failed";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  try {
    process.stdout.write(`${JSON.stringify(await run(process.argv.slice(2)))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
