process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import test from "node:test";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function runCli(relPath, args) {
  const res = spawnSync(process.execPath, [join(ROOT, relPath), ...args], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(res.status, 1, `${relPath} ${args.join(" ")} expected exit 1, got ${res.status}`);
  assert.equal(res.stdout, "", `${relPath} expected empty stdout on error`);
  const lines = res.stderr.trim().split(/\r?\n/);
  assert.equal(lines.length, 1, `${relPath} expected single-line JSON stderr, got: ${res.stderr}`);
  const payload = JSON.parse(lines[0]);
  assert.equal(payload?.error?.code, "INVALID_ARGUMENT", `${relPath} expected INVALID_ARGUMENT`);
  assert.equal(typeof payload?.error?.message, "string");
  return payload.error.message;
}

test("cli-errors helper formats static allowlists without echoing input", async () => {
  const mod = await import("../src/cli-errors.js");
  assert.equal(
    mod.unknownCommandMessage(["info", "init", "info"]),
    "unknown command; allowed: info, init",
  );
  assert.equal(
    mod.unknownCommandMessage(["start", "status"], "unknown queue command"),
    "unknown queue command; allowed: start, status",
  );
  assert.equal(mod.unknownCommandMessage([]), "unknown command");

  assert.equal(
    mod.unknownOptionMessage(["project", "--out", "project"]),
    "unknown option; allowed: --project, --out",
  );
  assert.equal(
    mod.unknownOptionMessage(["--project", "--no-details"], "unknown option or positional argument"),
    "unknown option or positional argument; allowed: --project, --no-details",
  );
  assert.equal(mod.unknownOptionMessage([]), "unknown option; allowed: none");

  assert.equal(
    mod.missingOptionMessage(["db", "--out", "db"]),
    "required option is missing; missing: --db, --out",
  );
  assert.equal(mod.missingOptionMessage([]), "required option is missing");

  // Defensive handling of Sets, null/non-iterables, bare strings, and bare "--"
  assert.equal(
    mod.unknownOptionMessage(new Set(["project", "out"])),
    "unknown option; allowed: --project, --out",
  );
  assert.equal(mod.unknownCommandMessage(null), "unknown command");
  assert.equal(mod.unknownOptionMessage({}), "unknown option; allowed: none");
  assert.equal(mod.missingOptionMessage(123), "required option is missing");
  assert.equal(mod.unknownCommandMessage("info"), "unknown command");
  assert.equal(mod.unknownOptionMessage("project"), "unknown option; allowed: none");
  assert.equal(mod.missingOptionMessage("db"), "required option is missing");
  assert.equal(
    mod.unknownOptionMessage(["--", "project"]),
    "unknown option; allowed: --project",
  );
  assert.equal(
    mod.missingOptionMessage(["--", "db"]),
    "required option is missing; missing: --db",
  );
});

const PUBLIC_CLIS = [
  {
    cli: "src/cli.js",
    sampleCommand: "show",
    expectedCommands: ["show", "propose", "confirm", "revoke", "check", "defaults", "model"],
    expectedOptions: ["--db"],
    missingArgs: ["confirm"],
    expectedMissing: ["--db", "--revision", "--by", "--evidence"],
  },
  {
    cli: "src/project-cli.js",
    sampleCommand: "info",
    expectedCommands: ["info", "init", "brief", "tree", "apply", "progress"],
    expectedOptions: ["--project"],
    missingArgs: ["init"],
    expectedMissing: ["--project", "--name", "--objective"],
  },
  {
    cli: "src/progress-cli.js",
    sampleCommand: "write",
    expectedCommands: ["write", "check", "show"],
    expectedOptions: ["--project", "--out"],
    missingArgs: ["show"],
    expectedMissing: ["--project"],
  },
  {
    cli: "src/tree-table-cli.js",
    sampleCommand: "plan",
    expectedCommands: ["plan", "json"],
    expectedOptions: ["--project", "--root", "--columns", "--depth", "--format", "--unfinished"],
    missingArgs: ["plan"],
    expectedMissing: ["--project"],
  },
  {
    cli: "src/html-cli.js",
    sampleCommand: "export",
    optionPrefix: "unknown option or positional argument",
    expectedCommands: ["export", "repo", "gantt", "er"],
    expectedOptions: ["--project", "--out", "--root", "--no-details"],
    missingArgs: ["er"],
    expectedMissing: ["--db", "--out"],
  },
  {
    cli: "src/schedule-cli.js",
    sampleCommand: "plan",
    expectedCommands: ["plan"],
    expectedOptions: ["--project", "--calendar-file", "--continuous"],
    missingArgs: ["plan"],
    expectedMissing: ["--project"],
  },
  {
    cli: "src/backup-cli.js",
    sampleCommand: "restore",
    expectedCommands: ["backup", "check", "restore"],
    expectedOptions: ["--project", "--file", "--replace"],
    missingArgs: ["restore"],
    expectedMissing: ["--project", "--file"],
  },
  {
    cli: "src/baseline-cli.js",
    sampleCommand: "compare",
    expectedCommands: ["compare"],
    expectedOptions: ["--project", "--baseline", "--root"],
    missingArgs: ["compare"],
    expectedMissing: ["--project", "--baseline"],
  },
  {
    cli: "src/schema-upgrade-cli.js",
    sampleCommand: "status",
    expectedCommands: ["status", "upgrade"],
    expectedOptions: ["--project"],
    missingArgs: ["upgrade"],
    expectedMissing: ["--project"],
  },
  {
    cli: "src/release-check-cli.js",
    sampleCommand: "check",
    expectedCommands: ["check"],
    expectedOptions: ["--skill", "--remote", "--timeout"],
    missingArgs: ["check", "--timeout"],
    expectedMissing: [],
  },
  {
    cli: "src/forecast-cli.js",
    sampleCommand: "forecast",
    expectedCommands: ["forecast"],
    expectedOptions: ["--project", "--root", "--days"],
    missingArgs: ["forecast"],
    expectedMissing: ["--project"],
  },
  {
    cli: "src/trace-cli.js",
    sampleCommand: "input",
    expectedCommands: ["input", "unused"],
    expectedOptions: ["--project", "--id"],
    missingArgs: ["input"],
    expectedMissing: ["--project", "--id"],
  },
  {
    cli: "src/evidence-cli.js",
    sampleCommand: "check",
    expectedCommands: ["bind", "check"],
    expectedOptions: ["--project", "--node", "--ref"],
    missingArgs: ["bind"],
    expectedMissing: ["--project", "--node", "--file", "--input-id", "--out"],
  },
  {
    cli: "src/advisor-cli.js",
    sampleCommand: "preview",
    expectedCommands: ["preview", "run"],
    expectedOptions: ["--request"],
    missingArgs: ["run"],
    expectedMissing: ["--request", "--out"],
  },
  {
    cli: "src/headless-cli.js",
    sampleCommand: "jobs",
    expectedCommands: ["run", "node-prompt", "jobs", "queue"],
    expectedOptions: ["--file", "--out-dir", "--stop-on-fail"],
    missingArgs: ["jobs"],
    expectedMissing: ["--file", "--out-dir"],
  },
  {
    cli: "src/evolve-cli.js",
    sampleCommand: "cycle",
    expectedCommands: ["cycle", "eligible"],
    expectedOptions: ["--project", "--root", "--node", "--push", "--timeout"],
    missingArgs: ["eligible"],
    expectedMissing: ["--project"],
  },
];

test("all 16 public CLIs list static allowed commands, options, and missing required options without echoing secrets", () => {
  const secretCmd = "SECRET_CMD_TOKEN_9911";
  const secretOpt = "SECRET_OPT_TOKEN_9922";

  for (const spec of PUBLIC_CLIS) {
    const cmdMsg = runCli(spec.cli, [secretCmd]);
    assert.ok(cmdMsg.startsWith("unknown command; allowed: "), `${spec.cli}: ${cmdMsg}`);
    assert.ok(!cmdMsg.includes(secretCmd), `${spec.cli} must not echo command input`);
    for (const cmd of spec.expectedCommands) {
      assert.ok(cmdMsg.includes(cmd), `${spec.cli} missing allowed command ${cmd}: ${cmdMsg}`);
    }

    const optMsg = runCli(spec.cli, [spec.sampleCommand, `--${secretOpt}`, "val"]);
    const expectedPrefix = `${spec.optionPrefix ?? "unknown option"}; allowed: `;
    assert.ok(optMsg.startsWith(expectedPrefix), `${spec.cli}: ${optMsg}`);
    assert.ok(!optMsg.includes(secretOpt), `${spec.cli} must not echo option input`);
    for (const opt of spec.expectedOptions) {
      assert.ok(optMsg.includes(opt), `${spec.cli} missing allowed option ${opt}: ${optMsg}`);
    }

    if (spec.expectedMissing.length > 0) {
      const missMsg = runCli(spec.cli, spec.missingArgs);
      assert.ok(missMsg.startsWith("required option is missing; missing: "), `${spec.cli}: ${missMsg}`);
      for (const opt of spec.expectedMissing) {
        assert.ok(missMsg.includes(opt), `${spec.cli} missing required option ${opt}: ${missMsg}`);
      }
    }
  }
});

test("special CLI branches and contract-frozen opaque CLIs behave as specified", () => {
  const secretSub = "SECRET_QUEUE_SUB_9933";
  const queueMsg = runCli("src/headless-cli.js", ["queue", secretSub]);
  assert.ok(queueMsg.startsWith("unknown queue command; allowed: "), queueMsg);
  assert.ok(!queueMsg.includes(secretSub));
  for (const sub of ["start", "add", "decide", "hold", "resume", "retry", "status"]) {
    assert.ok(queueMsg.includes(sub), `queue missing ${sub}: ${queueMsg}`);
  }

  const queueDecideMissing = runCli("src/headless-cli.js", ["queue", "decide"]);
  assert.equal(queueDecideMissing, "required option is missing; missing: --dir, --job, --action");

  const htmlGanttOpt = runCli("src/html-cli.js", ["gantt", "--SECRET_GANTT_9944"]);
  assert.ok(htmlGanttOpt.startsWith("unknown option or positional argument; allowed: "), htmlGanttOpt);
  assert.ok(htmlGanttOpt.includes("--continuous") && htmlGanttOpt.includes("--calendar-file"));
  assert.ok(!htmlGanttOpt.includes("SECRET_GANTT_9944"));

  const htmlRepoOpt = runCli("src/html-cli.js", ["repo", "--SECRET_REPO_9945"]);
  assert.ok(htmlRepoOpt.includes("--worktree") && htmlRepoOpt.includes("--exclude"));
  assert.ok(!htmlRepoOpt.includes("SECRET_REPO_9945"));

  const depMissing = runCli("src/project-cli.js", ["dependencies", "--project", "/tmp/nonexistent-pm-project"]);
  assert.equal(depMissing, "required option is missing; one of: --file, --stored");

  // Contract-frozen opaque CLIs remain unchanged
  assert.equal(
    runCli("src/preflight-cli.js", ["SECRET_PREFLIGHT_9955"]),
    "Invalid preflight argument or input",
  );
  assert.equal(
    runCli("src/ux-cli.js", ["SECRET_UX_9966"]),
    "Invalid UX CLI argument",
  );
});
