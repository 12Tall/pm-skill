// 测试辅助：探测当前文件系统能力，供依赖它的测试按能力跳过（不按平台名猜）。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
