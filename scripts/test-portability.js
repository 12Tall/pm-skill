#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ALLOW = /portability-allow:\s*\S/u;
const IDENTIFIER = "[A-Za-z_$][\\w$]*";

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function lineNumber(text, index) {
  return text.slice(0, index).split("\n").length;
}

function normalizeRelative(path) {
  const normalized = posix.normalize(path.replaceAll("\\", "/"));
  if (normalized === "./") return ".";
  return normalized.startsWith("./") ? normalized.slice(2) : normalized;
}

function isAllowed(text, line) {
  return lexicalScan(text).commentRanges.some(({ start, end, raw }) => {
    if (!ALLOW.test(raw)) return false;
    const first = lineNumber(text, start);
    const last = lineNumber(text, Math.max(start, end - 1));
    return (line >= first && line <= last) || (line - 1 >= first && line - 1 <= last);
  });
}

function decodeLiteral(value) {
  const quote = value[0];
  const body = value.slice(1, -1);
  let output = "";
  for (let index = 0; index < body.length; index += 1) {
    if (body[index] !== "\\") {
      output += body[index];
      continue;
    }
    index += 1;
    if (index >= body.length) return null;
    const escaped = body[index];
    const simple = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", 0: "\0" };
    if (Object.hasOwn(simple, escaped)) {
      if (escaped === "0" && /[0-9]/u.test(body[index + 1] ?? "")) return null;
      output += simple[escaped];
    } else if (escaped === quote || escaped === "\\" || escaped === "/") {
      output += escaped;
    } else if (escaped === "x") {
      const digits = body.slice(index + 1, index + 3);
      if (!/^[0-9A-Fa-f]{2}$/u.test(digits)) return null;
      output += String.fromCodePoint(Number.parseInt(digits, 16));
      index += 2;
    } else if (escaped === "u") {
      if (body[index + 1] === "{") {
        const closing = body.indexOf("}", index + 2);
        if (closing === -1) return null;
        const digits = body.slice(index + 2, closing);
        if (!/^[0-9A-Fa-f]+$/u.test(digits)) return null;
        const point = Number.parseInt(digits, 16);
        if (point > 0x10FFFF) return null;
        output += String.fromCodePoint(point);
        index = closing;
      } else {
        const digits = body.slice(index + 1, index + 5);
        if (!/^[0-9A-Fa-f]{4}$/u.test(digits)) return null;
        output += String.fromCodePoint(Number.parseInt(digits, 16));
        index += 4;
      }
    } else if (escaped === "\n") {
      // 行续接不产生字符。
    } else if (escaped === "\r") {
      if (body[index + 1] === "\n") index += 1;
    } else {
      // JavaScript 的非转义字符按其自身解码，例如 "\\-"。
      output += escaped;
    }
  }
  return output;
}

function literalValue(argument) {
  const trimmed = argument.trim();
  const match = /^(["'])(?:\\.|(?!\1)[^\\\r\n])*\1$/u.exec(trimmed);
  return match ? decodeLiteral(trimmed) : null;
}

const LEXICAL_CACHE = new Map();
const REGEX_PREFIX_WORDS = new Set([
  "return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await",
]);
const REGEX_PREFIX_CHARACTERS = new Set("(,=:[!&|?{};+-*%~^<>");

function maskRange(output, text, start, end) {
  for (let index = start; index < end; index += 1) {
    output[index] = text[index] === "\n" ? "\n" : " ";
  }
}

function lexicalScan(text) {
  const cached = LEXICAL_CACHE.get(text);
  if (cached) return cached;
  const code = text.split("");
  const plain = text.split("");
  const literals = [];
  const commentRanges = [];

  function consumeComment(start) {
    let end = start + 2;
    if (text[start + 1] === "/") {
      while (end < text.length && text[end] !== "\n") end += 1;
    } else {
      while (end < text.length && !(text[end] === "*" && text[end + 1] === "/")) end += 1;
      end = Math.min(text.length, end + 2);
    }
    const raw = text.slice(start, end);
    commentRanges.push({ start, end, raw });
    maskRange(code, text, start, end);
    maskRange(plain, text, start, end);
    return end;
  }

  function consumeString(start) {
    const quote = text[start];
    let end = start + 1;
    while (end < text.length) {
      if (text[end] === "\\") end += 2;
      else if (text[end] === quote) {
        end += 1;
        break;
      } else end += 1;
    }
    const raw = text.slice(start, end);
    literals.push({ start, end, value: literalValue(raw) });
    maskRange(code, text, start, end);
    return end;
  }

  function consumeRegex(start) {
    let end = start + 1;
    let characterClass = false;
    while (end < text.length) {
      if (text[end] === "\\") {
        end += 2;
        continue;
      }
      if (text[end] === "[") characterClass = true;
      else if (text[end] === "]") characterClass = false;
      else if (text[end] === "/" && !characterClass) {
        end += 1;
        while (/[A-Za-z]/u.test(text[end] ?? "")) end += 1;
        break;
      } else if (text[end] === "\n") break;
      end += 1;
    }
    maskRange(code, text, start, end);
    return end;
  }

  function consumeTemplate(start) {
    maskRange(code, text, start, start + 1);
    maskRange(plain, text, start, start + 1);
    let segmentStart = start + 1;
    let index = segmentStart;
    while (index < text.length) {
      if (text[index] === "\\") {
        index += 2;
        continue;
      }
      if (text[index] === "`") {
        maskRange(code, text, segmentStart, index + 1);
        maskRange(plain, text, segmentStart, index + 1);
        return index + 1;
      }
      if (text[index] === "$" && text[index + 1] === "{") {
        maskRange(code, text, segmentStart, index + 1);
        maskRange(plain, text, segmentStart, index + 1);
        const end = consumeCode(index + 2, true);
        index = end;
        segmentStart = end;
        continue;
      }
      index += 1;
    }
    maskRange(code, text, segmentStart, index);
    maskRange(plain, text, segmentStart, index);
    return index;
  }

  function consumeCode(start, stopAtTemplateBrace = false) {
    let index = start;
    const delimiters = [];
    let previousToken = null;
    let lineHasCode = false;
    while (index < text.length) {
      const character = text[index];
      const next = text[index + 1];
      if (/\s/u.test(character)) {
        if (character === "\n") lineHasCode = false;
        index += 1;
        continue;
      }
      if (character === "/" && (next === "/" || next === "*")) {
        index = consumeComment(index);
        continue;
      }
      if (character === '"' || character === "'") {
        index = consumeString(index);
        previousToken = "value";
        lineHasCode = true;
        continue;
      }
      if (character === "`") {
        index = consumeTemplate(index);
        previousToken = "value";
        lineHasCode = true;
        continue;
      }
      if (character === "/") {
        const expectsExpression = !lineHasCode
          || previousToken === null
          || REGEX_PREFIX_WORDS.has(previousToken)
          || (previousToken.length === 1 && REGEX_PREFIX_CHARACTERS.has(previousToken));
        if (expectsExpression) {
          index = consumeRegex(index);
          previousToken = "value";
          lineHasCode = true;
          continue;
        }
        previousToken = "/";
        lineHasCode = true;
        index += next === "=" ? 2 : 1;
        continue;
      }
      if (/[A-Za-z_$]/u.test(character)) {
        const beginning = index;
        index += 1;
        while (/[\w$]/u.test(text[index] ?? "")) index += 1;
        previousToken = text.slice(beginning, index);
        lineHasCode = true;
        continue;
      }
      if (/[0-9]/u.test(character)) {
        index += 1;
        while (/[\w.]/u.test(text[index] ?? "")) index += 1;
        previousToken = "value";
        lineHasCode = true;
        continue;
      }
      if (stopAtTemplateBrace && character === "}" && delimiters.length === 0) return index + 1;
      if (character === "(" || character === "[" || character === "{") delimiters.push(character);
      else if (
        (character === ")" && delimiters.at(-1) === "(")
        || (character === "]" && delimiters.at(-1) === "[")
        || (character === "}" && delimiters.at(-1) === "{")
      ) delimiters.pop();
      previousToken = character;
      lineHasCode = true;
      index += 1;
    }
    return index;
  }

  consumeCode(0);
  literals.sort((left, right) => left.start - right.start);
  const result = { code: code.join(""), plain: plain.join(""), literals, commentRanges };
  LEXICAL_CACHE.set(text, result);
  return result;
}

// 供其它开发脚本复用同一套词法边界；返回副本，避免调用方改动缓存。
export function scanJavaScriptLexical(text) {
  const result = lexicalScan(text);
  return {
    code: result.code,
    plain: result.plain,
    literals: result.literals.map((literal) => ({ ...literal })),
  };
}

function findClosing(text, start, open, close) {
  const code = lexicalScan(text).code;
  let depth = 0;
  for (let index = start; index < code.length; index += 1) {
    if (code[index] === open) depth += 1;
    else if (code[index] === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function splitArguments(text) {
  const code = lexicalScan(text).code;
  const argumentsList = [];
  let start = 0;
  let round = 0;
  let square = 0;
  let curly = 0;
  for (let index = 0; index < code.length; index += 1) {
    const character = code[index];
    if (character === "(") round += 1;
    else if (character === ")") round -= 1;
    else if (character === "[") square += 1;
    else if (character === "]") square -= 1;
    else if (character === "{") curly += 1;
    else if (character === "}") curly -= 1;
    else if (character === "," && round === 0 && square === 0 && curly === 0) {
      argumentsList.push(text.slice(start, index));
      start = index + 1;
    }
  }
  argumentsList.push(text.slice(start));
  return argumentsList;
}

function rootNames(text) {
  const roots = new Set();
  const plain = lexicalScan(text).plain;
  const declaration = new RegExp(`^const\\s+(${IDENTIFIER})\\s*=([\\s\\S]*?);`, "gmu");
  for (const match of plain.matchAll(declaration)) {
    if (/import\.meta\.(?:url|dirname)/u.test(match[2]) && /["']\.\.["']/u.test(match[2])) {
      roots.add(match[1]);
    }
  }
  const skillImport = /^import\s*\{([^}]+)\}\s*from\s*["']\.\.\/src\/capability-query\.js["']/gmu;
  for (const match of plain.matchAll(skillImport)) {
    if (/(?:^|,)\s*SKILL_ROOT\s*(?:,|$)/u.test(match[1])) roots.add("SKILL_ROOT");
  }
  return roots;
}

function readingFirstArguments(text) {
  const masked = codeMask(text);
  const pattern = /(?<![\w$.])(?:(?:fs|promises|fsPromises)\s*\.\s*)?(?:readFileSync|readFile|createReadStream|openSync|open|readdirSync|readdir|statSync|lstatSync)\s*\(/gu;
  const argumentsList = [];
  for (const match of masked.matchAll(pattern)) {
    const opening = masked.indexOf("(", match.index);
    const closing = findClosing(masked, opening, "(", ")");
    if (closing === -1) continue;
    const first = splitArguments(text.slice(opening + 1, closing))[0] ?? "";
    const leading = /^\s*/u.exec(first)[0].length;
    const value = first.trim();
    if (value !== "") argumentsList.push({ index: opening + 1 + leading, value });
  }
  return argumentsList;
}

function hermeticTarget({ expression, index, file, roots }) {
  if (roots.size > 0) {
    const pathCall = new RegExp(`^(join|resolve)\\s*\\(\\s*(${[...roots].map(escapeRegex).join("|")})\\s*,`, "u").exec(codeMask(expression));
    if (pathCall) {
      const opening = expression.indexOf("(");
      const closing = findClosing(expression, opening, "(", ")");
      if (closing === expression.length - 1) {
        const args = splitArguments(expression.slice(opening + 1, closing));
        const values = args.slice(1).map(literalValue);
        if (values.length > 0 && values.every((value) => value !== null)) {
          if (pathCall[1] === "join") {
            return { index, target: normalizeRelative(posix.join(...values)) };
          }
          const repositoryRoot = "/__portability_repository_root__";
          const resolved = posix.resolve(repositoryRoot, ...values);
          const target = resolved === repositoryRoot
            ? "."
            : resolved.startsWith(`${repositoryRoot}/`)
              ? resolved.slice(repositoryRoot.length + 1)
              : resolved;
          return { index, target };
        }
      }
    }
  }
  if (!/^new\s+URL\s*\(/u.test(codeMask(expression))) return null;
  const opening = expression.indexOf("(");
  const closing = findClosing(expression, opening, "(", ")");
  if (closing !== expression.length - 1) return null;
  const args = splitArguments(expression.slice(opening + 1, closing));
  if (args.length !== 2 || args[1].trim() !== "import.meta.url") return null;
  const relative = literalValue(args[0]);
  if (relative === null || !relative.startsWith("../")) return null;
  return {
    index,
    target: normalizeRelative(posix.join(posix.dirname(file.path), relative)),
  };
}

export function scanHermetic({ files, isTracked }) {
  const violations = [];
  for (const file of files) {
    const roots = rootNames(file.text);
    for (const argument of readingFirstArguments(file.text)) {
      const found = hermeticTarget({ expression: argument.value, index: argument.index, file, roots });
      if (!found) continue;
      const line = lineNumber(file.text, found.index);
      const outsideRepository = found.target.startsWith("/");
      if (!isAllowed(file.text, line) && (outsideRepository || !isTracked(found.target))) {
        violations.push({ rule: "P1", file: file.path, line, target: found.target });
      }
    }
  }
  return violations;
}

function maskComments(text) {
  return lexicalScan(text).plain;
}

function codeMask(text) {
  return lexicalScan(text).code;
}

function literalTokens(text) {
  return lexicalScan(text).literals;
}

function markerKinds(text, includeHost) {
  const kinds = new Set();
  const tokens = literalTokens(text);
  const hosts = new Set(["claude-code", "antigravity"]);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const next = tokens[index + 1];
    if (token.value === "hooks" && next?.value === "--project"
      && /^\s*,\s*$/u.test(text.slice(token.end, next.start))) {
      kinds.add("hooks");
    }
    if (!includeHost || !hosts.has(token.value)) continue;
    const previous = tokens[index - 1];
    if (previous?.value === "--host" && /^\s*,\s*$/u.test(text.slice(previous.end, token.start))) {
      kinds.add("host");
    }
    const before = codeMask(text.slice(0, token.start));
    if (/\bhost\s*:\s*$/u.test(before) || /\brunCheck\s*\([^)]*,\s*$/u.test(before)) {
      kinds.add("host");
    }
  }
  return kinds;
}

function calledNames(text, names) {
  const found = new Set();
  for (const name of names) {
    if (new RegExp(`\\b${name.replaceAll("$", "\\$")}\\s*\\(`, "u").test(text)) found.add(name);
  }
  return found;
}

function functionsIn(text) {
  const masked = codeMask(text);
  const patterns = [
    new RegExp(`^(?:async\\s+)?function\\s+(${IDENTIFIER})\\s*\\(`, "gmu"),
    new RegExp(`^const\\s+(${IDENTIFIER})\\s*=\\s*(?:async\\s*)?\\(`, "gmu"),
  ];
  const functions = new Map();
  for (const pattern of patterns) {
    for (const match of masked.matchAll(pattern)) {
      const parameters = masked.indexOf("(", match.index);
      const parameterEnd = findClosing(masked, parameters, "(", ")");
      if (parameterEnd === -1) continue;
      const opening = masked.indexOf("{", parameterEnd + 1);
      if (opening === -1) continue;
      const closing = findClosing(masked, opening, "{", "}");
      if (closing === -1) continue;
      functions.set(match[1], text.slice(opening + 1, closing));
    }
  }
  return functions;
}

function platformConstants(text) {
  const names = new Set();
  const plain = maskComments(text);
  const declaration = new RegExp(`^const\\s+(${IDENTIFIER})\\s*=([\\s\\S]*?);`, "gmu");
  for (const match of plain.matchAll(declaration)) {
    if (/process\.platform/u.test(codeMask(match[2]))) names.add(match[1]);
  }
  return names;
}

function testBlocks(text) {
  const masked = codeMask(text);
  const blocks = [];
  for (const match of masked.matchAll(/^test\s*\(/gmu)) {
    const opening = masked.indexOf("(", match.index);
    const closing = findClosing(masked, opening, "(", ")");
    if (closing === -1) continue;
    blocks.push({ index: match.index, text: text.slice(match.index, closing + 1) });
  }
  return blocks;
}

function testName(block) {
  return /^test\s*\(\s*(["'])((?:\\.|(?!\1)[^\\])*)\1/u.exec(block)?.[2] ?? "<unknown>";
}

function directOptionDeclaresWindows(options) {
  const code = codeMask(options);
  let round = 0;
  let square = 0;
  let curly = 0;
  for (let index = 0; index < code.length; index += 1) {
    const character = code[index];
    if (character === "(") round += 1;
    else if (character === ")") round -= 1;
    else if (character === "[") square += 1;
    else if (character === "]") square -= 1;
    else if (character === "{") curly += 1;
    else if (character === "}") curly -= 1;
    if (curly !== 1 || round !== 0 || square !== 0 || !/[A-Za-z_$]/u.test(character)) continue;
    const beginning = index;
    index += 1;
    while (/[\w$]/u.test(code[index] ?? "")) index += 1;
    const name = code.slice(beginning, index);
    // 只认属性键位置：前一个非空白字符是对象的“{”或同层“,”；条件表达式等处的同名标识符不算。
    let before = beginning - 1;
    while (before >= 0 && /\s/u.test(code[before])) before -= 1;
    const atKey = code[before] === "{" || code[before] === ",";
    while (/\s/u.test(code[index] ?? "")) index += 1;
    if (atKey && (name === "skip" || name === "todo") && code[index] === ":") return true;
    index -= 1;
  }
  return false;
}

function testOptionsDeclareWindows(block) {
  const opening = codeMask(block).indexOf("(");
  const closing = findClosing(block, opening, "(", ")");
  if (opening === -1 || closing === -1) return false;
  const args = splitArguments(block.slice(opening + 1, closing));
  if (args.length < 3) return false;
  const options = args[1].trim();
  return options.startsWith("{") && options.endsWith("}") && directOptionDeclaresWindows(options);
}

function topLevelIndex(text, wanted) {
  const code = codeMask(text);
  let round = 0;
  let square = 0;
  let curly = 0;
  for (let index = 0; index < code.length; index += 1) {
    const character = code[index];
    if (character === "(") round += 1;
    else if (character === ")") round -= 1;
    else if (character === "[") square += 1;
    else if (character === "]") square -= 1;
    else if (character === "{") curly += 1;
    else if (character === "}") curly -= 1;
    else if (character === wanted && round === 0 && square === 0 && curly === 0) return index;
  }
  return -1;
}

function bindingNames(pattern) {
  // 先去掉注释，避免解构中的注释干扰名字识别。
  let value = maskComments(pattern).trim();
  const names = new Set();
  if (value.startsWith("...")) value = value.slice(3).trim();
  const equal = topLevelIndex(value, "=");
  if (equal !== -1) value = value.slice(0, equal).trim();
  if (/^[A-Za-z_$][\w$]*$/u.test(value)) {
    names.add(value);
    return names;
  }
  if ((value.startsWith("{") && value.endsWith("}")) || (value.startsWith("[") && value.endsWith("]"))) {
    const object = value[0] === "{";
    for (const part of splitArguments(value.slice(1, -1))) {
      const trimmed = part.trim();
      if (trimmed === "") continue;
      if (object) {
        const colon = topLevelIndex(trimmed, ":");
        const target = colon === -1 ? trimmed : trimmed.slice(colon + 1);
        for (const name of bindingNames(target)) names.add(name);
      } else {
        for (const name of bindingNames(trimmed)) names.add(name);
      }
    }
  }
  return names;
}

function addParameterNames(parameters, names) {
  for (const parameter of splitArguments(parameters)) {
    for (const name of bindingNames(parameter)) names.add(name);
  }
}

function locallyDeclaredNames(block) {
  const code = codeMask(block);
  const names = new Set();
  const functions = new RegExp(`\\bfunction\\s+(${IDENTIFIER})`, "gu");
  for (const match of code.matchAll(functions)) names.add(match[1]);

  const declarations = /\b(?:const|let|var)\b/gu;
  for (const match of code.matchAll(declarations)) {
    let index = match.index + match[0].length;
    while (index < code.length) {
      while (/\s/u.test(code[index] ?? "")) index += 1;
      const start = index;
      if (code[index] === "{" || code[index] === "[") {
        const closing = findClosing(code, index, code[index], code[index] === "{" ? "}" : "]");
        if (closing === -1) break;
        index = closing + 1;
      } else {
        const identifier = new RegExp(`^${IDENTIFIER}`, "u").exec(code.slice(index));
        if (!identifier) break;
        index += identifier[0].length;
      }
      for (const name of bindingNames(block.slice(start, index))) names.add(name);
      let round = 0;
      let square = 0;
      let curly = 0;
      while (index < code.length) {
        const character = code[index];
        if (character === "(") round += 1;
        else if (character === ")") round -= 1;
        else if (character === "[") square += 1;
        else if (character === "]") square -= 1;
        else if (character === "{") curly += 1;
        else if (character === "}") curly -= 1;
        if (round === 0 && square === 0 && curly === 0 && (character === "," || character === ";")) break;
        index += 1;
      }
      if (code[index] !== ",") break;
      index += 1;
    }
  }

  const functionParameters = /\bfunction(?:\s+[A-Za-z_$][\w$]*)?\s*\(/gu;
  for (const match of code.matchAll(functionParameters)) {
    const opening = code.indexOf("(", match.index);
    const closing = findClosing(code, opening, "(", ")");
    if (closing !== -1) addParameterNames(block.slice(opening + 1, closing), names);
  }
  for (let opening = code.indexOf("("); opening !== -1; opening = code.indexOf("(", opening + 1)) {
    const closing = findClosing(code, opening, "(", ")");
    if (closing === -1 || !/^\s*=>/u.test(code.slice(closing + 1))) continue;
    addParameterNames(block.slice(opening + 1, closing), names);
  }
  const singleArrow = new RegExp(`\\b(?:async\\s+)?(${IDENTIFIER})\\s*=>`, "gu");
  for (const match of code.matchAll(singleArrow)) names.add(match[1]);
  return names;
}

export function scanWindows({ files }) {
  const violations = [];
  for (const file of files) {
    const includeHost = literalTokens(file.text).some((token) => token.value?.includes("host-check-cli.js"));
    const functions = functionsIn(file.text);
    const marked = new Map([...functions].map(([name, body]) => [name, markerKinds(maskComments(body), includeHost)]));
    let changed = true;
    while (changed) {
      changed = false;
      for (const [name, body] of functions) {
        const kinds = marked.get(name);
        for (const called of calledNames(codeMask(body), functions.keys())) {
          for (const kind of marked.get(called)) {
            if (!kinds.has(kind)) {
              kinds.add(kind);
              changed = true;
            }
          }
        }
      }
    }
    const constants = platformConstants(file.text);
    const wrappedTestSkipsWindows = /^const\s+test\s*=\s*skipOnWindows\s*\(/mu.test(codeMask(file.text));
    for (const block of testBlocks(file.text)) {
      const uncommented = maskComments(block.text);
      const kinds = markerKinds(uncommented, includeHost);
      const localNames = locallyDeclaredNames(block.text);
      for (const called of calledNames(codeMask(block.text), functions.keys())) {
        if (localNames.has(called)) continue;
        for (const kind of marked.get(called)) kinds.add(kind);
      }
      const blockCode = codeMask(block.text);
      if (/\bgenerate\s*:/u.test(blockCode)) kinds.delete("host");
      if (kinds.size === 0) continue;
      const line = lineNumber(file.text, block.index);
      const declared = wrappedTestSkipsWindows
        || testOptionsDeclareWindows(block.text)
        || /process\.platform|\bwin32\b/u.test(blockCode)
        || literalTokens(block.text).some((token) => token.value === "win32")
        || [...constants].some((name) => !localNames.has(name)
          && new RegExp(`\\b${name.replaceAll("$", "\\$")}\\b`, "u").test(blockCode))
        || isAllowed(file.text, line);
      if (!declared) violations.push({ rule: "P2", file: file.path, line, test: testName(block.text) });
    }
  }
  return violations;
}

function usage() {
  return { usage: "node scripts/test-portability.js [--root DIR]", options: { "--root": "仓库根目录", "--help": "显示用法" } };
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  if (argv.length === 0) return { root: resolve(dirname(fileURLToPath(import.meta.url)), "..") };
  if (argv.length === 2 && argv[0] === "--root" && argv[1] !== "") {
    return { root: resolve(argv[1]) };
  }
  throw new Error("参数无效");
}

function trackedPaths(root) {
  const result = spawnSync("git", ["-C", root, "ls-files", "-z"], {
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) throw new Error("无法读取git已跟踪文件");
  const files = Buffer.from(result.stdout).toString("utf8").split("\0").filter(Boolean);
  const tracked = new Set(["."]);
  for (const path of files) {
    const normalized = path.replaceAll("\\", "/");
    tracked.add(normalized);
    let parent = posix.dirname(normalized);
    while (parent !== "." && parent !== "/") {
      tracked.add(parent);
      parent = posix.dirname(parent);
    }
  }
  return { files, tracked };
}

function runCli() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error.message, ...usage() })}\n`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(`${JSON.stringify({ ok: true, ...usage() })}\n`);
    return;
  }
  try {
    const { files: trackedFiles, tracked } = trackedPaths(options.root);
    const paths = trackedFiles.filter((path) => /^test\/.*\.js$/u.test(path.replaceAll("\\", "/")));
    const files = paths.map((path) => ({
      path: path.replaceAll("\\", "/"),
      text: readFileSync(resolve(options.root, path), "utf8"),
    }));
    const violations = [
      ...scanHermetic({ files, isTracked: (path) => tracked.has(normalizeRelative(path)) }),
      ...scanWindows({ files }),
    ].sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line || left.rule.localeCompare(right.rule));
    process.stdout.write(`${JSON.stringify({ ok: violations.length === 0, violations })}\n`);
    if (violations.length > 0) process.exitCode = 1;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error.message, violations: [] })}\n`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli();
}
