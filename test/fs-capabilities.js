// 测试辅助：探测当前文件系统能力，供依赖它的测试按能力跳过（不按平台名猜）。
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function probeNonUtf8FileNames() {
  const directory = mkdtempSync(join(tmpdir(), "pm-fs-probe-"));
  try {
    writeFileSync(Buffer.concat([Buffer.from(`${directory}/bad-`, "utf8"), Buffer.from([0xff])]), "");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export const NON_UTF8_SKIP = probeNonUtf8FileNames()
  ? false
  : "filesystem rejects non-UTF-8 file names (e.g. macOS APFS EILSEQ)";

function probePosixModes() {
  const directory = mkdtempSync(join(tmpdir(), "pm-fs-probe-"));
  try {
    const file = join(directory, "mode");
    writeFileSync(file, "");
    chmodSync(file, 0o600);
    return (statSync(file).mode & 0o777) === 0o600;
  } catch {
    return false;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export const POSIX_MODES = probePosixModes();

// 文件系统支持 POSIX 权限位时严格断言；否则（如 Windows）不检查这一条
export function assertPosixMode(mode, expected) {
  if (POSIX_MODES) assert.equal(mode & 0o777, expected);
}

function probeSymlinks() {
  const directory = mkdtempSync(join(tmpdir(), "pm-fs-probe-"));
  try {
    writeFileSync(join(directory, "target"), "");
    symlinkSync(join(directory, "target"), join(directory, "link"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export const SYMLINK_SKIP = probeSymlinks() ? false : "cannot create symbolic links here (e.g. Windows without privilege)";
export const UNREADABLE_SKIP = POSIX_MODES ? false : "needs chmod 000 to make a file unreadable";
export const POSIX_SIGNAL_SKIP = process.platform === "win32" ? "needs POSIX signal exit status (SIGKILL)" : false;
export const WINDOWS_NAME_SKIP = process.platform === "win32" ? "fixture file name uses characters Windows forbids" : false;
