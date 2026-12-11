// CI 诊断：打印本机文件系统与 Node 行为的事实（不改项目数据），供按平台取证。
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync,
  mkdtempSync, openSync, rmSync, statSync, unlinkSync, writeFileSync, chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function attempt(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 160) };
  }
}

const report = { node: process.version, platform: process.platform, checks: {} };
let root;
try {
  root = mkdtempSync(join(tmpdir(), "pm-fs-probe-"));
  const file = join(root, "probe.bin");
  writeFileSync(file, "probe");
  const lst = lstatSync(file, { bigint: true });

  for (const [name, flags] of [["rdonly", constants.O_RDONLY], ["rdwr", constants.O_RDWR]]) {
    let fd;
    report.checks[`fsync_${name}`] = attempt(() => {
      fd = openSync(file, flags);
      const fst = fstatSync(fd, { bigint: true });
      const identity = { lstat: [String(lst.dev), String(lst.ino)], fstat: [String(fst.dev), String(fst.ino)] };
      identity.same = lst.dev === fst.dev && lst.ino === fst.ino;
      fsyncSync(fd);
      return identity;
    });
    if (fd !== undefined) report.checks[`close_${name}`] = attempt(() => closeSync(fd));
  }

  const linked = join(root, "linked.bin");
  report.checks.link = attempt(() => linkSync(file, linked));
  report.checks.unlink_original_after_link = attempt(() => unlinkSync(file));
  report.checks.linked_identity_same = attempt(() => {
    const after = lstatSync(linked, { bigint: true });
    return after.dev === lst.dev && after.ino === lst.ino;
  });
  report.checks.chmod_600_reads_back = attempt(() => {
    chmodSync(linked, 0o600);
    return (statSync(linked).mode & 0o777).toString(8);
  });
} catch (error) {
  report.setupError = { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 160) };
} finally {
  if (root !== undefined) report.checks.cleanup = attempt(() => rmSync(root, { recursive: true, force: true }));
  process.stdout.write(`${JSON.stringify(report)}\n`);
}
