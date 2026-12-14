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

export function literalValue(argument) {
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

export function lexicalScan(text) {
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
