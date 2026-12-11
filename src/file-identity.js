// 文件身份比较：dev + ino。
// Windows 上 Node 22 的 lstat 会把 dev 报成 0，而 fstat 报真实卷号（CI 取证：
// scripts/ci-fs-probe.js）。此时只比较 ino（NTFS 卷内唯一的 64 位文件 ID）。
function isZero(value) {
  return value === 0 || value === 0n;
}

export function sameFileIdentity(left, right) {
  if (left.ino !== right.ino) return false;
  if (left.dev === right.dev) return true;
  return process.platform === "win32" && (isZero(left.dev) || isZero(right.dev));
}
