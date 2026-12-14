import { relative } from "node:path";

function normalizedFile(file) {
  const value = relative(process.cwd(), file).split("\\").join("/");
  return value === "" ? "." : value;
}

function emptyCounts() {
  return { pass: 0, fail: 0, skip: [], todo: 0 };
}

export default async function* platformReporter(source) {
  const files = new Map();
  for await (const event of source) {
    if ((event.type !== "test:pass" && event.type !== "test:fail")
      || typeof event.data?.file !== "string") continue;
    const file = normalizedFile(event.data.file);
    const counts = files.get(file) ?? emptyCounts();
    if (event.data.todo) {
      counts.todo += 1;
    } else if (event.data.skip) {
      counts.skip.push({
        name: typeof event.data.name === "string" ? event.data.name : file,
        reason: typeof event.data.skip === "string" ? event.data.skip : "未提供原因",
      });
    } else if (event.type === "test:fail") {
      counts.fail += 1;
    } else {
      counts.pass += 1;
    }
    files.set(file, counts);
  }
  yield `${JSON.stringify({ files: Object.fromEntries([...files].sort()) })}\n`;
}
