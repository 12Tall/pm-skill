// 测试辅助：整组功能按设计不支持 Windows 时，给该文件的每个测试加上跳过原因。
// 其它平台原样返回 node:test，行为不变。
export function skipOnWindows(test, reason) {
  if (process.platform !== "win32") return test;
  const wrapped = (name, ...rest) => {
    const fn = typeof rest[0] === "function" ? rest[0] : rest[1];
    const options = typeof rest[0] === "function" ? {} : (rest[0] ?? {});
    return test(name, { ...options, skip: reason }, fn);
  };
  return Object.assign(wrapped, test);
}
