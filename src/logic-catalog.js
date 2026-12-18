export const CATALOG_VERSION = 1;

export const LANGUAGES = Object.freeze({
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascript",
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".c": "c-cpp",
  ".h": "c-cpp",
  ".cc": "c-cpp",
  ".cpp": "c-cpp",
  ".cxx": "c-cpp",
  ".hpp": "c-cpp",
  ".hh": "c-cpp",
  ".java": "jvm",
  ".kt": "jvm",
  ".kts": "jvm",
  ".cs": "csharp",
  ".rb": "ruby",
  ".php": "php",
  ".swift": "swift",
  ".sh": "shell",
  ".bash": "shell",
  ".zsh": "shell",
  ".ps1": "shell",
});

function item(id, title, languages, checks) {
  const frozenChecks = Object.fromEntries(
    Object.entries(checks).map(([language, rows]) => [language, Object.freeze([...rows])]),
  );
  return Object.freeze({
    id,
    title,
    languages: languages === "*" ? "*" : Object.freeze([...languages]),
    checks: Object.freeze(frozenChecks),
  });
}

export const CATALOG = Object.freeze([
  item("res.memory", "内存泄漏", "*", {
    "*": ["缓存、Map或列表只增不删", "闭包长期持有大对象"],
    javascript: ["监听器未移除或定时器未清除"],
    typescript: ["监听器未移除或定时器未清除"],
    python: ["含__del__的循环引用或全局缓存无法回收"],
  }),
  item("res.queue", "队列与缓冲上限", "*", {
    "*": ["无上限队列或缓冲撑爆内存", "上限过小导致丢数据或生产者卡住", "缺少背压"],
    javascript: ["stream未处理背压"],
  }),
  item("res.handle", "句柄与连接回收", "*", {
    "*": ["文件、连接、socket或锁在出错分支未释放", "缺少finally、with、defer或RAII"],
  }),
  item("res.order", "回收顺序", "*", {
    "*": ["关闭后继续使用或重复关闭"],
    "c-cpp": ["释放后使用、重复释放或悬垂指针"],
    rust: ["unsafe代码中的生命周期错误"],
  }),
  item("res.process", "子进程生命周期", "*", {
    "*": ["父进程退出后子进程残留", "未处理子进程exit或error", "stdout或stderr缓冲写满后阻塞"],
  }),
  item("con.race", "竞态", "*", {
    "*": ["先检查后使用形成TOCTOU", "并发写同一文件或数据库但没有锁", "并发修改共享可变状态"],
  }),
  item("con.async", "异步遗漏", ["javascript", "typescript", "python", "rust", "csharp", "jvm"], {
    "*": ["异步调用未等待", "rejection未处理", "回调可能被多次调用"],
    python: ["协程未await"],
  }),
  item("con.hang", "挂起与死锁", "*", {
    "*": ["没有超时而一直等待", "锁未释放或锁顺序不一致"],
    go: ["goroutine或channel泄漏"],
  }),
  item("con.retry", "重试风暴", "*", {
    "*": ["重试无上限、无退避或无抖动", "连续失败放大下游流量"],
  }),
  item("num.bound", "边界", "*", {
    "*": ["差一、空集合、负数或除零处理错误", "循环终止条件错误"],
  }),
  item("num.precision", "精度与溢出", "*", {
    "*": ["浮点数直接比较相等"],
    javascript: ["超过2^53的整数失真"],
    typescript: ["超过2^53的整数失真"],
    "c-cpp": ["整数溢出或截断"],
    go: ["整数溢出或截断"],
    rust: ["整数溢出或截断"],
    jvm: ["整数溢出或截断"],
    csharp: ["整数溢出或截断"],
  }),
  item("num.unit", "单位与编码", "*", {
    "*": ["毫秒与秒混用", "字节、字符与码点混用", "时区或跨日计算错误", "路径编码处理错误"],
  }),
  item("state.machine", "状态与分支", "*", {
    "*": ["非法状态转移", "遗漏分支或缺少default", "条件取反", "早返回跳过必要步骤"],
  }),
  item("state.error", "吞错与fail-open", "*", {
    "*": ["catch后忽略错误", "默认值掩盖错误", "出错后按成功处理", "错误码被覆盖"],
  }),
  item("state.atomic", "原子性", "*", {
    "*": ["部分失败后未回滚", "写文件未使用临时文件加改名", "多步更新缺少事务"],
  }),
  item("state.idempotent", "幂等与缓存", "*", {
    "*": ["重放或重复提交导致重复生效", "缓存键缺少必要字段", "使用过期数据"],
  }),
  item("sec.authz", "授权顺序", "*", {
    "*": ["遗漏授权检查", "先执行后检查", "检查对象与实际使用对象不一致"],
  }),
  item("sec.injection", "注入", "*", {
    "*": ["拼接命令、SQL或HTML", "正则表达式灾难回溯"],
    javascript: ["对象合并导致原型污染"],
    typescript: ["对象合并导致原型污染"],
    python: ["使用不可信pickle或eval"],
  }),
  item("sec.path", "路径越界", "*", {
    "*": ["路径穿越或符号链接逃逸", "Windows短名、大小写或分隔符绕过"],
  }),
  item("sec.secret", "泄密", "*", {
    "*": ["密钥进入日志、报错、报告或提示"],
  }),
  item("dos.limit", "资源上限", "*", {
    "*": ["输入大小、递归深度、并发数或单次读取量无上限"],
  }),
  item("plat.diff", "跨平台差异", "*", {
    "*": ["路径分隔符或大小写差异", "换行或权限位差异", "realpath行为差异"],
  }),
  item("mem.unsafe", "内存安全", ["c-cpp", "rust"], {
    "*": ["缓冲区越界或未初始化读取"],
    rust: ["unsafe块或FFI边界违反内存安全约束"],
  }),
]);

export function detectLanguages(paths) {
  const found = new Set();
  for (const path of paths) {
    if (typeof path !== "string") continue;
    const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    const name = path.slice(slash + 1).toLowerCase();
    const dot = name.lastIndexOf(".");
    if (dot < 0) continue;
    const language = LANGUAGES[name.slice(dot)];
    if (language) found.add(language);
  }
  return [...found].sort();
}

export function trimCatalog(languages) {
  const selected = Array.isArray(languages) ? [...new Set(languages)] : [];
  return CATALOG
    .filter(({ languages: supported }) =>
      supported === "*" || selected.some((language) => supported.includes(language)))
    .map(({ id, title, checks }) => ({
      id,
      title,
      // 多语言共用同一句检查时只保留一次。
      checks: [...new Set([
        ...(checks["*"] ?? []),
        ...selected.flatMap((language) => checks[language] ?? []),
      ])],
    }));
}
