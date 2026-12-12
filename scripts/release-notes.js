#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderReleaseNotes } from "../src/release-notes.js";

const USAGE = "node scripts/release-notes.js --repo DIR --to REF [--from REF] [--tag TAG]";
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  throw codedError("INVALID_ARGUMENT", message);
}

function gitEnvironment() {
  const environment = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) environment[key] = value;
  }
  environment.GIT_OPTIONAL_LOCKS = "0";
  environment.GIT_NO_LAZY_FETCH = "1";
  environment.LC_ALL = "C";
  return environment;
}

function runGit(root, args) {
  const result = spawnSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd: root,
    env: gitEnvironment(),
    encoding: null,
    shell: false,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
  });
  if (result.error || result.signal !== null || result.status !== 0) {
    throw codedError("GIT_FAILED", "Git command failed");
  }
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0);
}

function optionValue(value, name) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    value.startsWith("-")
  ) invalid(`${name} is invalid`);
  return value;
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  if (argv.includes("--help")) invalid("--help must be used alone");
  const allowed = new Set(["repo", "to", "from", "tag"]);
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--") || token.length === 2) invalid("unexpected argument");
    const name = token.slice(2);
    if (!allowed.has(name)) invalid("unknown option");
    if (Object.hasOwn(options, name)) invalid("duplicate option");
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) invalid("option value is missing");
    options[name] = value;
    index += 1;
  }
  if (!Object.hasOwn(options, "repo") || !Object.hasOwn(options, "to")) {
    invalid("required option is missing");
  }
  optionValue(options.to, "to");
  if (options.from !== undefined) optionValue(options.from, "from");
  if (options.tag !== undefined && (options.tag.length === 0 || options.tag.includes("\0"))) {
    invalid("tag is invalid");
  }
  let root;
  try {
    root = realpathSync(resolve(options.repo));
    if (!statSync(root).isDirectory()) throw new Error("not a directory");
  } catch {
    invalid("repo must be an existing directory");
  }
  return { root, to: options.to, from: options.from, tag: options.tag };
}

function stripLineEnding(buffer) {
  let end = buffer.length;
  if (end > 0 && buffer[end - 1] === 0x0a) end -= 1;
  if (end > 0 && buffer[end - 1] === 0x0d) end -= 1;
  return buffer.subarray(0, end);
}

function resolveCommit(root, ref) {
  // Peel tags (annotated tags carry their own object) to the commit.
  const value = stripLineEnding(runGit(root, [
    "rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`,
  ])).toString("ascii");
  if (!SHA_PATTERN.test(value)) throw codedError("GIT_FAILED", "Git returned an invalid commit");
  return value;
}

function listCommits(root, from, to) {
  const range = from === undefined ? to : `${from}..${to}`;
  const text = runGit(root, ["rev-list", "--reverse", range, "--"]).toString("ascii").trim();
  if (text.length === 0) return [];
  const commits = text.split("\n");
  if (commits.some((sha) => !SHA_PATTERN.test(sha))) {
    throw codedError("GIT_FAILED", "Git returned an invalid commit list");
  }
  return commits;
}

function subjectFor(root, sha) {
  return stripLineEnding(runGit(root, [
    "show", "-s", "--no-show-signature", "--format=%s", sha, "--",
  ])).toString("utf8");
}

function emptyTreeHash(commit) {
  const algorithm = commit.length === 64 ? "sha256" : "sha1";
  return createHash(algorithm).update(Buffer.from("tree 0\0", "ascii")).digest("hex");
}

function changedFileCount(root, from, to) {
  const output = runGit(root, [
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    from ?? emptyTreeHash(to),
    to,
    "--",
  ]);
  let count = 0;
  let start = 0;
  for (let index = 0; index < output.length; index += 1) {
    if (output[index] !== 0) continue;
    if (index > start) count += 1;
    start = index + 1;
  }
  if (start !== output.length) throw codedError("GIT_FAILED", "Git returned invalid paths");
  return count;
}

export function run(argv) {
  const options = parseArguments(argv);
  if (options.help) return { usage: USAGE };
  const commit = resolveCommit(options.root, options.to);
  const previous = options.from === undefined
    ? null
    : resolveCommit(options.root, options.from);
  const shas = listCommits(options.root, previous === null ? undefined : previous, commit);
  const commits = shas.map((sha) => ({ sha, subject: subjectFor(options.root, sha) }));
  return renderReleaseNotes({
    tag: options.tag ?? commit.slice(0, 12),
    commit,
    previous,
    changedFiles: changedFileCount(options.root, previous === null ? undefined : previous, commit),
    commits,
  });
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message = typeof error?.message === "string" && error.message.length > 0
    ? error.message
    : "operation failed";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const result = run(process.argv.slice(2));
    process.stdout.write(typeof result === "string" ? result : `${JSON.stringify(result)}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
