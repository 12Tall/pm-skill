#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const JOURNEY_FILES = [
  "test/runtime-onboarding-journey-acceptance.test.js",
  "test/runtime-onboarding-journey.test.js",
  "test/skill-journey-acceptance.test.js",
  "test/skill-journey-boundaries-acceptance.test.js",
  "test/skill-journey-boundaries.test.js",
];

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PHASES = new Set(["all", "suite", "journeys"]);
const VALUE_OPTIONS = new Set(["--phase", "--tap", "--work"]);
const FLAG_OPTIONS = new Set(["--keep", "--list", "--help"]);
const USAGE = {
  usage: "node scripts/test-full.js [--phase all|suite|journeys] [--tap FILE] [--work DIR] [--keep] [--list]",
  options: {
    "--phase": ["all", "suite", "journeys"],
    "--tap": "copy suite TAP to FILE; requires --phase suite",
    "--work": "existing empty non-symlink directory",
    "--keep": "keep an automatically created work directory after success",
    "--list": "print the planned files without creating anything",
    "--help": "print this JSON usage",
  },
};

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  throw error;
}

function parseArguments(argv) {
  const seen = new Set();
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (!VALUE_OPTIONS.has(option) && !FLAG_OPTIONS.has(option)) {
      invalid(`Unknown option: ${option ?? ""}`);
    }
    if (seen.has(option)) invalid(`${option} must be supplied once`);
    seen.add(option);
    if (VALUE_OPTIONS.has(option)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) invalid(`${option} requires a value`);
      values.set(option, value);
      index += 1;
    } else {
      values.set(option, true);
    }
  }
  if (values.has("--help") && values.size !== 1) invalid("--help must be used alone");
  if (values.has("--list") && values.has("--help")) invalid("--list cannot be used with --help");
  const phase = values.get("--phase") ?? "all";
  if (!PHASES.has(phase)) invalid("--phase must be all, suite, or journeys");
  if (values.has("--tap") && phase !== "suite") invalid("--tap requires --phase suite");
  return {
    phase,
    tap: values.get("--tap"),
    work: values.get("--work"),
    keep: values.has("--keep"),
    list: values.has("--list"),
    help: values.has("--help"),
  };
}

function testFiles(directory, prefix) {
  if (!existsSync(directory)) return [];
  if (!statSync(directory).isDirectory()) invalid(`${prefix || directory} must be a directory`);
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.js"))
    .map((entry) => `${prefix}${entry.name}`)
    .sort();
}

export function planFullRun(repoRoot) {
  const journeyFiles = [...JOURNEY_FILES].sort();
  for (const file of journeyFiles) {
    if (!existsSync(join(repoRoot, ...file.split("/")))) invalid(`Missing journey file: ${file}`);
  }
  const discovered = [
    ...testFiles(join(repoRoot, "test"), "test/"),
    ...testFiles(join(repoRoot, "test", "evolved"), "test/evolved/"),
  ].sort();
  const journeys = new Set(journeyFiles);
  return {
    suiteFiles: discovered.filter((file) => !journeys.has(file)),
    journeyFiles,
  };
}

function canonicalWork(value) {
  // resolve() drops a trailing separator or "/.", which would make lstat follow a symlink.
  const path = resolve(value);
  if (!existsSync(path)) invalid("--work must be an existing directory");
  if (lstatSync(path).isSymbolicLink()) invalid("--work must not be a symlink");
  if (!statSync(path).isDirectory()) invalid("--work must be a directory");
  if (readdirSync(path).length !== 0) invalid("--work must be empty");
  return realpathSync.native(path);
}

function makeWork(options) {
  if (options.work !== undefined) return { path: canonicalWork(options.work), automatic: false };
  const path = mkdtempSync(join(tmpdir(), "pm-test-full-"));
  return { path: realpathSync.native(path), automatic: true };
}

function runToFile(command, args, { cwd, env, output }) {
  const descriptor = openSync(output, "w");
  try {
    return spawnSync(command, args, {
      cwd,
      env,
      shell: false,
      stdio: ["ignore", descriptor, descriptor],
      windowsHide: true,
    });
  } finally {
    closeSync(descriptor);
  }
}

function runTriage(repoRoot, tap, stem) {
  const json = `${stem}.triage.json`;
  const markdown = `${stem}.triage.md`;
  const result = spawnSync(process.execPath, [
    join(repoRoot, "scripts", "ci-triage.js"),
    "--tap", tap,
    "--platform", process.platform,
    "--node", process.versions.node,
    "--baseline", join(repoRoot, "test", "fixtures", "ci-known-failures.json"),
    "--json", json,
    "--markdown", markdown,
  ], {
    cwd: repoRoot,
    env: process.env,
    shell: false,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error) invalid(`Could not run ci-triage.js: ${result.error.message}`);
  if (result.status === 64 || result.status === null) {
    invalid(result.stderr.trim() || "ci-triage.js could not classify TAP");
  }
  return { result, json, markdown };
}

function phaseSummary(name, files, child, triage, tap) {
  let report;
  try {
    report = JSON.parse(readFileSync(triage.json, "utf8"));
  } catch {
    invalid(`Could not read triage JSON for ${name}`);
  }
  const triageExit = triage.result.status;
  return {
    name,
    files,
    exit: child.status,
    triageExit,
    counts: report.counts,
    new: report.new.length,
    known: report.known.length,
    flaky: report.flaky.length,
    stale: report.stale.length,
    ok: triageExit === 0,
    tap,
  };
}

function runSuite(repoRoot, work, files, tapCopy) {
  const tap = join(work, "suite.tap");
  const child = runToFile(process.execPath, [
    "--test",
    "--test-reporter=tap",
    "--test-concurrency=4",
    "--test-timeout=300000",
    "--test-force-exit",
    ...files,
  ], { cwd: repoRoot, env: process.env, output: tap });
  if (child.error) invalid(`Could not run suite: ${child.error.message}`);
  if (tapCopy !== undefined) {
    const target = resolve(tapCopy);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(tap, target);
  }
  const triage = runTriage(repoRoot, tap, join(work, "suite"));
  return phaseSummary("suite", files, child, triage, tap);
}

function gitExport(repoRoot, work) {
  const result = spawnSync("git", ["-c", "core.fsmonitor=false", "ls-files", "-co", "--exclude-standard", "-z"], {
    cwd: repoRoot,
    env: process.env,
    shell: false,
    encoding: "buffer",
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) invalid(`Could not list export files: ${result.error.message}`);
  if (result.status !== 0) invalid(`git ls-files failed with exit ${result.status}`);
  const exportRoot = join(work, "export", "pm-skill");
  mkdirSync(exportRoot, { recursive: true });
  const paths = Buffer.from(result.stdout ?? []).toString("utf8").split("\0").filter(Boolean);
  for (const path of paths) {
    const segments = path.split("/");
    if ([".pm", ".pi", ".git"].includes(segments[0])) continue;
    const source = join(repoRoot, ...segments);
    const details = lstatSync(source);
    if (details.isSymbolicLink()) invalid(`Export contains a symlink: ${path}`);
    if (!details.isFile()) invalid(`Export entry is not a file: ${path}`);
    const target = join(exportRoot, ...segments);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    chmodSync(target, details.mode & 0o777);
  }
  return realpathSync.native(exportRoot);
}

function runJourneys(repoRoot, work, files) {
  const exportRoot = gitExport(repoRoot, work);
  const parent = join(work, "journeys");
  mkdirSync(parent);
  return files.map((file, index) => {
    const name = basename(file, ".test.js");
    const number = String(index + 1).padStart(2, "0");
    const journeyRoot = join(parent, `${number} 合成 旅程-${name}`);
    if (existsSync(journeyRoot)) invalid(`Journey root already exists: ${journeyRoot}`);
    const tap = join(work, `journey-${number}.tap`);
    const child = runToFile(process.execPath, ["--test", "--test-reporter=tap", file], {
      cwd: exportRoot,
      env: {
        ...process.env,
        PM_SKILL_BUNDLE: exportRoot,
        PM_JOURNEY_ROOT: journeyRoot,
      },
      output: tap,
    });
    if (child.error) invalid(`Could not run journey ${file}: ${child.error.message}`);
    const triage = runTriage(repoRoot, tap, join(work, `journey-${number}`));
    return phaseSummary(name, [file], child, triage, tap);
  });
}

function printableSummary(work, phases) {
  return {
    node: process.version,
    platform: process.platform,
    work,
    ok: phases.every((phase) => phase.ok),
    phases,
  };
}

function printError(error) {
  const message = typeof error?.message === "string" && error.message.length > 0
    ? error.message
    : "Invalid arguments";
  process.stderr.write(`${JSON.stringify({ error: { code: "INVALID_ARGUMENT", message } })}\n`);
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${JSON.stringify(USAGE)}\n`);
    return 0;
  }
  const plan = planFullRun(REPO_ROOT);
  if (options.list) {
    process.stdout.write(`${JSON.stringify({
      node: process.version,
      platform: process.platform,
      suiteFiles: plan.suiteFiles,
      journeyFiles: plan.journeyFiles,
    })}\n`);
    return 0;
  }

  const work = makeWork(options);
  const phases = [];
  if (options.phase === "all" || options.phase === "suite") {
    phases.push(runSuite(REPO_ROOT, work.path, plan.suiteFiles, options.tap));
  }
  if (options.phase === "all" || options.phase === "journeys") {
    phases.push(...runJourneys(REPO_ROOT, work.path, plan.journeyFiles));
  }
  const ok = phases.every((phase) => phase.ok);
  const remove = work.automatic && ok && !options.keep;
  if (remove) rmSync(work.path, { recursive: true, force: true });
  const reported = remove ? phases.map((phase) => ({ ...phase, tap: null })) : phases;
  process.stdout.write(`${JSON.stringify(printableSummary(remove ? null : work.path, reported))}\n`);
  return ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    printError(error);
    process.exitCode = 2;
  }
}
