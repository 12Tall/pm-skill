import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  linkSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { ensurePrivateDirectoryTree, stateRoot } from "./state-dir.js";

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const INPUT_KEYS = [
  "expected",
  "forbidden",
  "id",
  "origin",
  "scenario",
  "steps",
  "tags",
  "title",
  "verification",
];
const TEXT_FIELDS = ["title", "scenario", "expected", "forbidden", "verification"];
const MAX_TEXT_CODE_POINTS = 2000;

function failure(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function invalid(message) {
  failure("INVALID_ARGUMENT", message);
}

function templateDirectory(options = {}) {
  return join(stateRoot(options), "check-templates");
}

function ensureTemplateDirectory(options = {}) {
  const directory = ensurePrivateDirectoryTree(templateDirectory(options));
  // ensurePrivateDirectoryTree只对新建目录设权限；已存在的模板目录也收紧为0700（Windows不适用）。
  if (process.platform !== "win32") {
    const stat = lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) failure("INVALID_STATE", "模板目录不是普通目录");
    if ((stat.mode & 0o077) !== 0) chmodSync(directory, 0o700);
  }
  return directory;
}

function templatePath(directory, id) {
  if (typeof id !== "string" || !ID_PATTERN.test(id)) invalid("id格式无效");
  return join(directory, `${id}.json`);
}

function textValue(value, field) {
  if (typeof value !== "string") invalid(`${field}必须是字符串`);
  if ([...value].length > MAX_TEXT_CODE_POINTS) invalid(`${field}超过2000码点`);
}

// 按CommonMark：记住开启围栏的字符与长度；只有同字符、长度不小于开启、其后只有空白的行才关闭。
function hasLongCodeBlock(value) {
  let marker = null;
  let lines = 0;
  for (const line of value.split(/\r\n|\r|\n/u)) {
    const trimmed = line.trimStart();
    if (marker === null) {
      const opening = /^(`{3,}|~{3,})/u.exec(trimmed);
      if (opening) {
        marker = { char: opening[1][0], length: opening[1].length };
        lines = 0;
      }
    } else if ((() => {
      const closing = /^(`+|~+)\s*$/u.exec(trimmed);
      return closing !== null && closing[1][0] === marker.char && closing[1].length >= marker.length;
    })()) {
      if (lines > 40) return true;
      marker = null;
    } else {
      lines += 1;
      if (lines > 40) return true;
    }
  }
  return marker !== null && lines > 40;
}

function rejectedReason(value) {
  if (/\b[UO]-[A-Za-z0-9-]{2,}/u.test(value)) return "含输入ID";
  if (value.includes(".pm/")) return "含.pm/";
  if (value.includes("project.sqlite")) return "含project.sqlite";
  if (/(?:ghp_|github_pat_|sk-|AKIA|-----BEGIN)/u.test(value)) return "含疑似密钥";
  if (hasLongCodeBlock(value)) return "含超过40行的代码块";
  return null;
}

function inspectContent(value, field) {
  const reason = rejectedReason(value);
  if (reason !== null) invalid(`${field}${reason}`);
}

function originHash(path) {
  if (typeof path !== "string" || path.trim() === "") invalid("origin必须是来源项目路径");
  let real;
  try {
    real = realpathSync(path);
  } catch {
    invalid("origin必须是可读取的真实项目路径");
  }
  return createHash("sha256").update(real).digest("hex").slice(0, 16);
}

function validateInput(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) invalid("模板必须是对象");
  const keys = Object.keys(input).sort();
  if (keys.join("\0") !== [...INPUT_KEYS].sort().join("\0")) {
    invalid(`模板字段必须是${INPUT_KEYS.join("、")}`);
  }
  if (typeof input.id !== "string" || !ID_PATTERN.test(input.id)) invalid("id格式无效");
  inspectContent(input.id, "id");
  for (const field of TEXT_FIELDS) {
    textValue(input[field], field);
    inspectContent(input[field], field);
  }
  if (!Array.isArray(input.steps) || input.steps.length > 20) {
    invalid("steps须为不超过20项的数组");
  }
  input.steps.forEach((value, index) => {
    textValue(value, `steps[${index}]`);
    inspectContent(value, `steps[${index}]`);
  });
  if (!Array.isArray(input.tags)) invalid("tags必须是数组");
  input.tags.forEach((value, index) => {
    textValue(value, `tags[${index}]`);
    inspectContent(value, `tags[${index}]`);
  });
  return {
    version: 1,
    id: input.id,
    title: input.title,
    scenario: input.scenario,
    steps: [...input.steps],
    expected: input.expected,
    forbidden: input.forbidden,
    verification: input.verification,
    tags: [...input.tags],
    createdAt: new Date().toISOString(),
    origin: originHash(input.origin),
  };
}

function readTemplate(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) failure("INVALID_STATE", "模板路径不是普通文件");
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") failure("NOT_FOUND", "模板不存在");
    if (typeof error?.code === "string") throw error;
    failure("INVALID_STATE", "模板文件损坏");
  }
}

export function addCheckTemplate(input, options = {}) {
  const template = validateInput(input);
  const directory = ensureTemplateDirectory(options);
  const path = templatePath(directory, template.id);
  const temporary = join(directory, `.${template.id}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(template)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    chmodSync(temporary, 0o600);
    try {
      linkSync(temporary, path);
    } catch (error) {
      if (error?.code === "EEXIST") failure("CONFLICT", "模板id已存在");
      throw error;
    }
  } finally {
    rmSync(temporary, { force: true });
  }
  return template;
}

export function listCheckTemplates(options = {}) {
  const directory = templateDirectory(options);
  let names;
  try {
    names = readdirSync(directory);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  return names
    .filter((name) => ID_PATTERN.test(name.endsWith(".json") ? name.slice(0, -5) : ""))
    .sort()
    .map((name) => {
      const template = readTemplate(join(directory, name));
      return {
        id: template.id,
        title: template.title,
        tags: template.tags,
        createdAt: template.createdAt,
        origin: template.origin,
      };
    });
}

export function showCheckTemplate(id, options = {}) {
  const directory = templateDirectory(options);
  return readTemplate(templatePath(directory, id));
}

export function removeCheckTemplate(id, options = {}) {
  const directory = templateDirectory(options);
  const path = templatePath(directory, id);
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) failure("INVALID_STATE", "模板路径不是普通文件");
    unlinkSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") failure("NOT_FOUND", "模板不存在");
    throw error;
  }
  return { id, removed: true };
}
