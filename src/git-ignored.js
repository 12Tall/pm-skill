import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { gitEnvironment } from "./repo-snapshot.js";

export function gitIgnored(path) {
  try {
    const environment = gitEnvironment();
    const parent = dirname(path);
    const rootResult = spawnSync(
      "git",
      [
        "-c",
        "core.fsmonitor=false",
        "-C",
        parent,
        "rev-parse",
        "--show-toplevel",
      ],
      {
        encoding: "utf8",
        env: environment,
        shell: false,
        timeout: 5000,
        windowsHide: true,
      },
    );
    if (
      rootResult.error ||
      rootResult.signal !== null ||
      rootResult.status !== 0
    ) {
      return null;
    }
    const root = rootResult.stdout.trim();
    if (root.length === 0) return null;
    // Windows：临时目录常为 8.3 短名；git 返回长名，先展开后比较。
    const comparable =
      process.platform === "win32"
        ? join(realpathSync.native(dirname(path)), basename(path))
        : path;
    const relativePath = relative(resolve(root), comparable);
    if (
      relativePath === "" ||
      relativePath === ".." ||
      relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
    ) {
      return null;
    }
    const ignored = spawnSync(
      "git",
      [
        "-c",
        "core.fsmonitor=false",
        "-C",
        root,
        "check-ignore",
        "--no-index",
        "-q",
        "--",
        relativePath,
      ],
      {
        encoding: "utf8",
        env: environment,
        shell: false,
        timeout: 5000,
        windowsHide: true,
      },
    );
    if (ignored.error || ignored.signal !== null) return null;
    if (ignored.status === 0) return true;
    if (ignored.status === 1) return false;
    return null;
  } catch {
    return null;
  }
}
