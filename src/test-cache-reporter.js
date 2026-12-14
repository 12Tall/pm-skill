export default async function* testCacheReporter(source) {
  const files = new Map();
  for await (const event of source) {
    if ((event.type !== "test:pass" && event.type !== "test:fail")
      || typeof event.data?.file !== "string") continue;
    const current = files.get(event.data.file);
    if (event.type === "test:fail") files.set(event.data.file, "fail");
    else if (current !== "fail") files.set(event.data.file, "pass");
  }
  yield `${JSON.stringify({ files: Object.fromEntries([...files].sort()) })}\n`;
}
