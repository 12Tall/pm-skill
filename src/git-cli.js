import { TextDecoder } from "node:util";
import { fileURLToPath } from "node:url";
import { unknownCommandMessage } from "./cli-errors.js";
import { evaluateMergeGate, summarizeChecks } from "./git-gate.js";

const COMMANDS = ["checks", "merge-gate"];
const MAX_INPUT_BYTES = 1024 * 1024;

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function helpPayload() {
  return {
    usage: "node src/git-cli.js <checks|merge-gate> < stdin.json",
    commands: {
      checks: "checks < CHECKS_JSON",
      "merge-gate": "merge-gate < GATE_JSON",
    },
  };
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  if (argv.length === 0) throw invalid("a command is required");
  if (argv.length > 1) throw invalid("unexpected argument");
  if (!COMMANDS.includes(argv[0])) {
    throw invalid(unknownCommandMessage(COMMANDS));
  }
  return { command: argv[0] };
}

async function readStdin() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_INPUT_BYTES) throw invalid("stdin exceeds 1 MiB");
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
