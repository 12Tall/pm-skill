import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import { discoverGlobalHostCandidates } from "./global-hosts.js";
import { check as checkHost } from "./host-check-cli.js";
import { validateIssueIntakeConfig } from "./issue-intake.js";
import { readProgressSnapshot, renderProgressSummary } from "./progress-file.js";
import { checkRelease } from "./release-check.js";
import { prepareSqliteCli } from "./sqlite-cli.js";
import { isMainModule } from "./is-main.js";

const HOSTS = ["claude-code", "pi", "antigravity"];
const ALLOWED_OPTIONS = ["project", "host", "skill", "skip-update-check", "timeout"];

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function errorObject(error) {
  return {
    code: typeof error?.code === "string" ? error.code : "INTERNAL_ERROR",
    message: typeof error?.message === "string" && error.message.length > 0
      ? error.message
      : "operation failed",
  };
}

function pathValue(value, name) {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    throw invalid(`${name} must be a non-empty path without NUL`);
  }
  return value;
}

function hostValue(value) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !HOSTS.includes(value)) {
    throw invalid(`host is invalid; allowed: ${HOSTS.join(", ")}`);
  }
  return value;
}

function timeoutValue(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 120) {
    throw invalid("timeout must be an integer from 1 to 120");
  }
  return value;
}

function validateOptions(options) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw invalid("boot options must be an object");
  }
  const keys = Object.keys(options);
  const extra = keys.filter((key) => !["project", "host", "skill", "skipUpdateCheck", "timeout"].includes(key));
  if (extra.length > 0) throw invalid("boot options contain unknown keys");
  if (!Object.hasOwn(options, "project")) {
    throw invalid(missingOptionMessage(["project"]));
  }
  if (Object.hasOwn(options, "skipUpdateCheck") && typeof options.skipUpdateCheck !== "boolean") {
    throw invalid("skipUpdateCheck must be a boolean");
  }
  return {
    project: pathValue(options.project, "project"),
    host: hostValue(options.host),
    skill: options.skill === undefined ? undefined : pathValue(options.skill, "skill"),
    skipUpdateCheck: options.skipUpdateCheck === true,
    timeout: timeoutValue(options.timeout ?? 5),
  };
}

function runtimeSummary(profile, host) {
  if (profile === null) {
    return {
      status: "missing",
      revision: null,
      schemaVersion: null,
      hosts: [],
      needsOnboarding: true,
    };
  }
  const schemaVersion = profile.config.schemaVersion;
  const hosts = schemaVersion >= 3 ? profile.config.hosts : [profile.config.host];
  const hostMismatch = host !== undefined && !hosts.includes("*") && !hosts.includes(host);
  return {
    status: profile.state,
    revision: profile.revision,
    schemaVersion,
    hosts,
    needsOnboarding:
      profile.state !== "confirmed" || schemaVersion < 2 || hostMismatch,
  };
}

function issueIntakeSummary(fact) {
  if (fact === null || fact.certainty !== "confirmed") {
    return { status: "disabled" };
  }
  let value;
  try {
    value = JSON.parse(fact.value);
  } catch {
    throw invalid("git.issueIntake must contain valid JSON");
  }
  return { status: "enabled", ...validateIssueIntakeConfig(value) };
}

export async function boot(options = {}) {
  const checked = validateOptions(options);
  const actionsRequired = [];
  let store = null;
  let project;
  let runtime;
  let progress;
  let issueIntake;

  prepareSqliteCli();
  const [{ ProjectStore }, { RuntimeStore }] = await Promise.all([
    import("./project-store.js"),
    import("./store.js"),
  ]);

  try {
    store = new ProjectStore(checked.project, { readOnly: true });
    const brief = store.brief({ limit: 10 });
    project = {
      status: "ok",
      id: brief.project.id,
      name: brief.project.name,
      objective: brief.project.objective,
      revision: brief.project.revision,
      counts: brief.counts,
      activeNodes: brief.nodes,
      nextQuestion: brief.nextQuestion,
    };

    try {
      const runtimeStore = new RuntimeStore(store.info().dbPath, { readOnly: true });
      try {
        runtime = runtimeSummary(runtimeStore.get(), checked.host);
      } finally {
        runtimeStore.close();
      }
    } catch (error) {
      runtime = { status: "error", needsOnboarding: true, error: errorObject(error) };
    }
    if (runtime.needsOnboarding) {
      actionsRequired.push("M2: 运行配置需完成首次配置或重新确认");
    }

    try {
      progress = {
        status: "ok",
        markdown: renderProgressSummary(readProgressSnapshot(store)),
      };
    } catch (error) {
      progress = { status: "error", error: errorObject(error) };
    }

    try {
      issueIntake = issueIntakeSummary(store.fact("git.issueIntake"));
      if (issueIntake.status === "enabled") {
        actionsRequired.push("M5: 已启用 GitHub Issue 收件；执行 git.issue-intake");
      }
    } catch (error) {
      issueIntake = { status: "error", error: errorObject(error) };
    }
  } catch (error) {
    if (error?.code !== "NOT_INITIALIZED") throw error;
    project = { status: "not_initialized", error: errorObject(error) };
    runtime = { status: "skipped", reason: "project_not_initialized" };
    progress = { status: "skipped", reason: "project_not_initialized" };
    issueIntake = { status: "skipped", reason: "project_not_initialized" };
    actionsRequired.push("M1: 项目未建档；需用户同意后初始化");
  } finally {
    store?.close();
  }

  const update = checked.skipUpdateCheck
    ? { status: "skipped", reason: "skipped_by_flag" }
    : (() => {
        const result = checkRelease({
          skillDir: checked.skill,
          timeoutMs: checked.timeout * 1000,
        });
        return {
          status: result.status,
          current: result.current,
          latest: result.latest,
          reason: result.reason,
        };
      })();
  if (update.status === "update_available") {
    actionsRequired.push("M4: 有新版技能可用；询问用户是否更新");
  }

  let hostCheck;
  if (checked.host === undefined) {
    hostCheck = { status: "skipped", reason: "host_not_specified" };
  } else {
    try {
      const result = await checkHost({ project: checked.project, host: checked.host });
      hostCheck = {
        status: result.ok ? "ok" : "incomplete",
        host: result.host,
        ok: result.ok,
        missing: result.items
          .filter(({ status }) => status !== "ok")
          .map(({ id }) => id),
        checks: result.items,
      };
      if (!result.ok) actionsRequired.push("M6: 宿主执行机制不完整；逐项请求安装同意");
    } catch (error) {
      hostCheck = { status: "error", host: checked.host, error: errorObject(error) };
      actionsRequired.push("M6: 宿主执行机制检查失败；需人工核对");
    }
  }

  try {
    const moduleFile = await realpath(fileURLToPath(import.meta.url));
    const source = path.dirname(path.dirname(moduleFile));
    const candidates = await discoverGlobalHostCandidates({
      home: homedir(),
      source,
      currentHost: checked.host,
    });
    for (const host of candidates) {
      actionsRequired.push(
        `skill.global-doctor: 发现新增候选宿主 ${host}；运行 node scripts/global.js doctor --host ${host}`,
      );
    }
  } catch {
    // 全局共享发现只是启动提示，任何检查异常都不能影响 session.boot。
  }

  return { project, runtime, progress, update, issueIntake, hostCheck, actionsRequired };
}

function helpPayload() {
  return {
    usage: "node src/session-boot-cli.js boot --project ROOT [--host claude-code|pi|antigravity] [--skill DIR] [--skip-update-check] [--timeout SECONDS]",
    commands: {
      boot: "--project ROOT [--host claude-code|pi|antigravity] [--skill DIR] [--skip-update-check] [--timeout SECONDS]",
    },
  };
}

function parseArguments(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) {
    return { help: true };
  }
  if (argv.length === 0) throw invalid("a command is required");
  if (argv[0] !== "boot") throw invalid(unknownCommandMessage(["boot"]));

  const options = {};
  for (let index = 1; index < argv.length; ) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!ALLOWED_OPTIONS.includes(name)) {
      throw invalid(unknownOptionMessage(ALLOWED_OPTIONS));
    }
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");
    if (name === "skip-update-check") {
      options[name] = true;
      index += 1;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid(missingOptionMessage([name], "option value is missing"));
    }
    options[name] = value;
    index += 2;
  }
  if (!Object.hasOwn(options, "project")) {
    throw invalid(missingOptionMessage(["project"]));
  }
  const timeout = options.timeout === undefined
    ? 5
    : /^(?:[1-9]|[1-9]\d|1[01]\d|120)$/u.test(options.timeout)
      ? Number(options.timeout)
      : NaN;
  return {
    options: {
      project: options.project,
      host: options.host,
      skill: options.skill,
      skipUpdateCheck: options["skip-update-check"] === true,
      timeout,
    },
  };
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  return boot(parsed.options);
}

function printFailure(error) {
  process.stderr.write(`${JSON.stringify({ error: errorObject(error) })}\n`);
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
