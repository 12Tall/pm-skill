// 测试辅助：用已安装 pi 自身的 --help 判断参数支持，不假定版本。
// 只认“选项定义”位置：行首的选项列表（到两个以上空格为止），不认说明文字。
import { spawnSync } from "node:child_process";

export function declaredOptions(helpText) {
  const declared = new Set();
  for (const line of helpText.split(/\r?\n/u)) {
    const match = line.match(/^\s*(-[^\s].*?)(?:\s{2,}|$)/u);
    if (!match) continue;
    for (const part of match[1].split(",")) {
      const token = part.trim().split(/[\s=<[]/u)[0];
      if (/^--?[A-Za-z0-9][A-Za-z0-9-]*$/u.test(token)) declared.add(token);
    }
  }
  return declared;
}

export function missingPiOptions(piPath, options) {
  const help = spawnSync(piPath, ["--help"], {
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const declared = declaredOptions(`${help.stdout ?? ""}\n${help.stderr ?? ""}`);
  return options.filter((option) => !declared.has(option));
}
