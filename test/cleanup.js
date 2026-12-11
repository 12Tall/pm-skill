// 测试辅助：按后进先出执行清理（后打开的先关闭，最后删目录）。
// node:test 的 t.after 按注册顺序执行；Windows 不能删除仍被打开的文件。
const stacks = new WeakMap();

export function onCleanup(t, fn) {
  let stack = stacks.get(t);
  if (!stack) {
    stack = [];
    stacks.set(t, stack);
    t.after(async () => {
      let failed = false;
      let firstError;
      while (stack.length > 0) {
        const cleanup = stack.pop();
        try {
          await cleanup();
        } catch (error) {
          if (!failed) {
            failed = true;
            firstError = error;
          }
        }
      }
      if (failed) throw firstError;
    });
  }
  stack.push(fn);
}
