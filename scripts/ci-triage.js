#!/usr/bin/env node

import { readFile, writeFile } from "node:fs/promises";

const PLATFORMS = new Set(["linux", "darwin", "win32"]);
const REQUIRED = ["--tap", "--platform", "--node", "--baseline"];
const OPTIONAL = new Set(["--markdown", "--json"]);

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  throw error;
}

function parseArguments(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const option = argv[index];
    const value = argv[index + 1];
    if (!REQUIRED.includes(option) && !OPTIONAL.has(option)) {
      invalid(`Unknown option: ${option ?? ""}`);
    }
    if (value === undefined || value.startsWith("--")) {
      invalid(`${option} requires a value`);
    }
    if (values.has(option)) invalid(`${option} must be supplied once`);
    values.set(option, value);
  }
  for (const option of REQUIRED) {
    if (!values.has(option)) invalid(`${option} is required`);
  }
  const platform = values.get("--platform");
  if (!PLATFORMS.has(platform)) {
    invalid("--platform must be linux, darwin, or win32");
  }
  const node = values.get("--node");
  const match = /^(\d+)(?:\.|$)/u.exec(node);
  if (!match) invalid("--node must start with a numeric major version");
  return {
    tap: values.get("--tap"),
    platform,
    node,
    nodeMajor: match[1],
    baseline: values.get("--baseline"),
    markdown: values.get("--markdown"),
    json: values.get("--json"),
  };
}

async function readText(path, label) {
  try {
    return await readFile(path, "utf8");
  } catch {
    invalid(`${label} could not be read`);
  }
}

function scalar(value) {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"')))
  ) {
    if (trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return trimmed;
}

function locationFileAndLine(location) {
  // Windows 位置在 TAP 中写成双反斜杠；连续反斜杠合并为一个 /
  const normalized = location.replace(/\\+/gu, "/");
  // 取最后一个以“test”为完整路径段的位置（不匹配 contest/ 这类子串）
  const segment = normalized.lastIndexOf("/test/");
  const testIndex = segment !== -1 ? segment + 1 : normalized.startsWith("test/") ? 0 : -1;
  if (testIndex === -1) return { file: "", line: null };
  const relative = normalized.slice(testIndex);
  const match = /^(.*?):(\d+)(?::\d+)?$/u.exec(relative);
  if (!match) return { file: relative, line: null };
  return { file: match[1], line: Number(match[2]) };
}

function parseYamlBlock(lines, start) {
  const data = { location: "", code: "", message: "" };
  let inBlock = false;
  let blockIndent = -1;
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^(?:ok|not ok) \d+\b/u.test(line) || /^# (?:tests|pass|fail|skipped)\b/u.test(line)) break;
    if (!inBlock && /^\s+---\s*$/u.test(line)) {
      inBlock = true;
      blockIndent = /^\s*/u.exec(line)[0].length;
      continue;
    }
    if (!inBlock) continue;
    if (/^\s+\.\.\.\s*$/u.test(line) && /^\s*/u.exec(line)[0].length === blockIndent) break;
    const match = /^(\s+)(location|code|error|message):\s*(.*)$/u.exec(line);
    if (!match) continue;
    const [, indentation, key, value] = match;
    // 只认块自身缩进层级的字段；更深缩进属于块标量正文
    if (indentation.length !== blockIndent) continue;
    if (key === "location" && data.location === "") data.location = scalar(value);
    if (key === "code" && data.code === "") data.code = scalar(value);
    if ((key === "error" || key === "message") && data.message === "") {
      if (/^[|>][-+]?$/u.test(value.trim())) {
        for (let nested = index + 1; nested < lines.length; nested += 1) {
          const nestedLine = lines[nested];
          const nestedIndent = /^\s*/u.exec(nestedLine)[0].length;
          if (nestedLine.trim() !== "" && nestedIndent <= indentation.length) break;
          if (nestedLine.trim() !== "") {
            data.message = nestedLine.trim();
            break;
          }
        }
      } else {
        data.message = scalar(value);
      }
    }
  }
  return data;
}

function parseTap(text) {
  const lines = text.split(/\r?\n/u);
  const results = [];
  const summary = {};
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const result = /^(ok|not ok) (\d+) - (.*)$/u.exec(line);
    if (result) {
      let name = result[3].trim();
      const skipped = /\s+# SKIP(?:\s|$)/iu.test(name);
      name = name.replace(/\s+# SKIP(?:\s.*)?$/iu, "").trim();
      // node 的 TAP 名称把 \ 转义为 \\、# 转义为 \#：还原
      name = name.replace(/\\(.)/gu, "$1");
      const yaml = parseYamlBlock(lines, index + 1);
      results.push({ ok: result[1] === "ok", skipped, name, yaml });
      continue;
    }
    const count = /^# (tests|pass|fail|skipped) (\d+)\s*$/u.exec(line);
    if (count) summary[count[1]] = Number(count[2]);
  }

  const failures = results
    .filter((result) => !result.ok && !result.skipped)
    .map((result) => {
      const fileLevel = /^test[\\/].+\.test\.js$/u.test(result.name);
      const location = locationFileAndLine(result.yaml.location);
      return {
        file: fileLevel ? result.name.replaceAll("\\", "/") : location.file,
        line: fileLevel ? null : location.line,
        name: fileLevel ? result.name.replaceAll("\\", "/") : result.name,
        code: result.yaml.code,
        message: result.yaml.message,
      };
    });

  return {
    incomplete: summary.tests === undefined,
    counts: {
      tests: summary.tests ?? results.length,
      pass: summary.pass ?? results.filter((entry) => entry.ok && !entry.skipped).length,
      fail: summary.fail ?? failures.length,
      skipped: summary.skipped ?? results.filter((entry) => entry.skipped).length,
    },
    failures,
  };
}

function validateBaseline(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalid("The baseline must be an object");
  }
  if (value.version !== 1 || !Array.isArray(value.entries)) {
    invalid("The baseline must have version 1 and an entries array");
  }
  for (const entry of value.entries) {
    const validNode = entry?.node === "*" || (
      Array.isArray(entry?.node) && entry.node.every((item) => typeof item === "string")
    );
    if (
      entry === null ||
      typeof entry !== "object" ||
      typeof entry.file !== "string" ||
      typeof entry.name !== "string" ||
      !Array.isArray(entry.platforms) ||
      !entry.platforms.every((item) => PLATFORMS.has(item)) ||
      !validNode ||
      !["known", "flaky"].includes(entry.status) ||
      typeof entry.reason !== "string"
    ) {
      invalid("The baseline contains an invalid entry");
    }
  }
  return value.entries;
}

function applies(entry, platform, nodeMajor) {
  return entry.platforms.includes(platform) && (
    entry.node === "*" || entry.node.includes(nodeMajor)
  );
}

function classify(failures, entries, platform, nodeMajor) {
  const applicable = entries.filter((entry) => applies(entry, platform, nodeMajor));
  const matched = new Set();
  const groups = { new: [], known: [], flaky: [], stale: [] };
  for (const failure of failures) {
    const index = applicable.findIndex(
      (entry) => entry.file === failure.file && entry.name === failure.name,
    );
    if (index === -1) {
      groups.new.push(failure);
      continue;
    }
    matched.add(index);
    const entry = applicable[index];
    groups[entry.status].push({ ...failure, reason: entry.reason });
  }
  applicable.forEach((entry, index) => {
    if (entry.status === "known" && !matched.has(index)) {
      groups.stale.push({
        file: entry.file,
        line: null,
        name: entry.name,
        code: "",
        message: "",
        reason: entry.reason,
      });
    }
  });
  return groups;
}

function cell(value) {
  return String(value ?? "").replaceAll("|", "\\|").replaceAll(/\r?\n/gu, " ");
}

function truncate(value, maximum = 160) {
  const points = [...String(value ?? "")];
  return points.length <= maximum ? points.join("") : `${points.slice(0, maximum - 1).join("")}…`;
}

function failureTable(title, rows, includeDetails) {
  const output = [`## ${title}`, ""];
  if (includeDetails) {
    output.push("| file:line | name | code | message |", "| --- | --- | --- | --- |");
    for (const row of rows) {
      const location = row.line === null ? row.file : `${row.file}:${row.line}`;
      output.push(`| ${cell(location)} | ${cell(row.name)} | ${cell(row.code)} | ${cell(truncate(row.message))} |`);
    }
  } else {
    output.push("| file | name | reason |", "| --- | --- | --- |");
    for (const row of rows) {
      output.push(`| ${cell(row.file)} | ${cell(row.name)} | ${cell(row.reason)} |`);
    }
  }
  if (rows.length === 0) output.push(includeDetails ? "| — | — | — | — |" : "| — | — | — |");
  output.push("");
  return output;
}

function renderMarkdown(report) {
  const lines = [
    "# CI triage",
    "",
    "| platform | node | incomplete | tests | pass | fail | skipped | new | known | flaky | stale |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    `| ${report.platform} | ${report.node} | ${report.incomplete} | ${report.counts.tests} | ${report.counts.pass} | ${report.counts.fail} | ${report.counts.skipped} | ${report.new.length} | ${report.known.length} | ${report.flaky.length} | ${report.stale.length} |`,
    "",
    ...failureTable("New failures", report.new, true),
    ...failureTable("Known failures", report.known, false),
    ...failureTable("Flaky failures", report.flaky, false),
    ...failureTable("Stale baseline entries", report.stale, false),
  ];
  return `${lines.join("\n")}\n`;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const tap = parseTap(await readText(options.tap, "The TAP file"));
  let baseline;
  try {
    baseline = JSON.parse(await readText(options.baseline, "The baseline file"));
  } catch (error) {
    if (error?.code === "INVALID_ARGUMENT") throw error;
    invalid("The baseline must contain valid JSON");
  }
  const groups = classify(
    tap.failures,
    validateBaseline(baseline),
    options.platform,
    options.nodeMajor,
  );
  const report = {
    platform: options.platform,
    node: options.node,
    incomplete: tap.incomplete,
    counts: tap.counts,
    ...groups,
  };
  if (options.json) await writeFile(options.json, `${JSON.stringify(report, null, 2)}\n`);
  if (options.markdown) await writeFile(options.markdown, renderMarkdown(report));
  if (report.incomplete) process.exitCode = 2;
  else if (report.new.length > 0) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  const message = typeof error?.message === "string" && error.message.length > 0
    ? error.message
    : "Invalid arguments";
  process.stderr.write(`${JSON.stringify({ error: { code: "INVALID_ARGUMENT", message } })}\n`);
  process.exitCode = 64;
}
