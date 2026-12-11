// CI 诊断：打印本机文件系统与 Node 行为的事实（不改项目数据），供按平台取证。
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// 失败时最多重试 20 次（50ms 间隔），记录第几次成功与首个错误码
function attemptWithRetry(fn) {
  let first = null;
  for (let tries = 1; tries <= 20; tries += 1) {
    try {
      fn();
      return { ok: true, tries, firstError: first };
    } catch (error) {
      first ??= error?.code ?? String(error);
      sleep(50);
    }
  }
  return { ok: false, tries: 20, firstError: first };
}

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
  const fresh = join(root, "fresh-dir");
  mkdirSync(fresh);
  for (let index = 0; index < 200; index += 1) writeFileSync(join(fresh, `f${index}.js`), `export const v = ${index};\n`);
  report.checks.rename_dir_with_new_files = attemptWithRetry(() => renameSync(fresh, join(root, "renamed-dir")));
  const occupied = join(root, "occupied-empty-dir");
  mkdirSync(occupied);
  report.checks.rename_dir_onto_empty_dir = attempt(() => renameSync(join(root, "renamed-dir"), occupied));

  try {
    const { DatabaseSync } = await import("node:sqlite");
    const dbPath = join(root, "probe.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE t (v INTEGER); INSERT INTO t VALUES (1);");
    const vacuumed = join(root, "vacuum.sqlite");
    db.exec(`VACUUM INTO '${vacuumed.replaceAll("'", "''")}'`);
    db.close();
    report.checks.sqlite_unlink_after_close = attemptWithRetry(() => unlinkSync(dbPath));
    report.checks.vacuum_link = attemptWithRetry(() => linkSync(vacuumed, join(root, "published.sqlite")));
    report.checks.vacuum_unlink_after_link = attemptWithRetry(() => unlinkSync(vacuumed));
  } catch (error) {
    report.checks.sqlite = { ok: false, code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 160) };
  }
} catch (error) {
  report.setupError = { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 160) };
} finally {
  if (root !== undefined) report.checks.cleanup = attempt(() => rmSync(root, { recursive: true, force: true }));
  process.stdout.write(`${JSON.stringify(report)}\n`);
}
