// Claude Code mod：/pmp 忙时也立即执行，由本地脚本录入，不经过主模型。
const FAILED = "旁路录入失败";

export const register = (on) => {
  on("session.start", async ($, e, next) => {
    await $.command.register({
      name: "pmp",
      description: "旁路录入需求，由独立模型整理成待办，不影响当前任务",
      argumentHint: "<需求内容>",
      immediate: true,
    });
    return next(e);
  });

  on("command.run", { command: "pmp" }, async ($, e) => {
    const args = e.args ?? "";
    try {
      const stat = await $.fs.stat($.plugin.root, { resolve: true });
      const pluginRoot = stat?.realPath ?? $.plugin.root;
      // 源目录与本仓库副本都在技能根下三级；其他项目的副本由安装器写明技能根。
      let root = `${pluginRoot}/../../..`;
      try {
        const saved = JSON.parse(await $.fs.read(`${pluginRoot}/skill-root.json`));
        if (typeof saved?.root === "string" && saved.root.length > 0) root = saved.root;
      } catch {
        // 没有该文件时使用默认位置。
      }
      // 子进程默认在会话目录启动，提交程序据此查找项目。
      const result = await $.process.run(
        ["node", `${root}/src/pmp-submit.js`, "--host", "claude-code"],
        { stdin: JSON.stringify({ prompt: `/pmp ${args}` }) },
      );
      const { text } = JSON.parse(result.stdout);
      if (typeof text !== "string") throw new Error("提交程序未返回结果");
      return { text, isTextDisplayOnly: true };
    } catch (error) {
      return { text: `${FAILED}：${error?.message ?? "未知错误"}\n原话：${args}`, isTextDisplayOnly: true };
    }
  });
};
