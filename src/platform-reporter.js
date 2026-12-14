import { relative } from "node:path";

function normalizedFile(file) {
  const value = relative(process.cwd(), file).split("\\").join("/");
  return value === "" ? "." : value;
}

// 计数之外记下各结果的用例名，供关闭失败审查时核对“失败用例确实运行并通过”。
function emptyCounts() {
  return { pass: 0, fail: 0, skip: [], todo: 0, passNames: [], failNames: [], todoNames: [] };
}

export default async function* platformReporter(source) {
  const files = new Map();
  for await (const event of source) {
    if ((event.type !== "test:pass" && event.type !== "test:fail")
      || typeof event.data?.file !== "string") continue;
    const file = normalizedFile(event.data.file);
    const counts = files.get(file) ?? emptyCounts();
    const name = typeof event.data.name === "string" ? event.data.name : file;
    if (event.data.todo) {
      counts.todo += 1;
      counts.todoNames.push(name);
    } else if (event.data.skip) {
      counts.skip.push({
        name,
        reason: typeof event.data.skip === "string" ? event.data.skip : "未提供原因",
      });
    } else if (event.type === "test:fail") {
      counts.fail += 1;
      counts.failNames.push(name);
    } else {
      counts.pass += 1;
      counts.passNames.push(name);
    }
    files.set(file, counts);
  }
  yield `${JSON.stringify({ files: Object.fromEntries([...files].sort()) })}\n`;
}
