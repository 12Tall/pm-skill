import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** 判断模块是否为直接运行的入口；技能目录常以链接接入宿主，须比较真实路径。 */
export function isMainModule(moduleUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
