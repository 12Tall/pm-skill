import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { flushStagedProposalsSafe } from "../../src/pmp-hook-helper.js";

const PMP_CLI_PATH = resolve(
  fileURLToPath(import.meta.url),
  "../../../src/pmp-cli.js",
);

function report(ctx, message, level = "info") {
  if (ctx?.hasUI && typeof ctx?.ui?.notify === "function") {
    ctx.ui.notify(message, level);
  }
}

export default function registerPmpExtension(pi) {
  pi.on("agent_end", async (_event, ctx) => {
    const notice = await flushStagedProposalsSafe(ctx.cwd, "pi-agent-end");
    if (notice) report(ctx, notice, "info");
  });

  pi.registerCommand("pmp", {
    description: "旁路记录需求并由独立模型后台梳理，任务结束后生效",
    handler: async (args, ctx) => {
      const text = typeof args === "string" ? args.trim() : "";
      if (text.length === 0) {
        report(ctx, "用法：/pmp <需求内容>", "warning");
        return;
      }
      try {
        const { createStagedProposal } = await import("../../src/pmp-store.js");
        const created = createStagedProposal(ctx.cwd, {
          text,
          source: "direct:user:pmp:pi",
          actor: "pi-pmp",
        });
        const child = spawn(
          process.execPath,
          [PMP_CLI_PATH, "analyze", "--project", ctx.cwd, "--id", created.id],
          { cwd: ctx.cwd, detached: true, stdio: "ignore" },
        );
        child.unref();
        report(
          ctx,
          `已旁路录入 ${created.id}（原话 ${created.inputId}），独立模型正在后台梳理，当前任务结束后生效。`,
          "info",
        );
      } catch (error) {
        report(
          ctx,
          `旁路录入失败：${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    },
  });
}
