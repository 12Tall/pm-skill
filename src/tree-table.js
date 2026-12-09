import { invalidKeysMessage } from "./key-errors.js";
const MAX_COLUMNS = 20;
const MAX_ROWS = 10_000;
const MAX_DEPTH = 100;
const FORMATS = new Set(["markdown", "text"]);
const ALIGNMENTS = new Set(["left", "right"]);
const MARKDOWN_SPECIAL = new Set([
  "\\",
  "`",
  "*",
  "_",
  "{",
  "}",
  "[",
  "]",
  "(",
  ")",
  "#",
  "+",
  "-",
  ".",
  "!",
  "|",
  "~",
]);
const WHITE_SPACE = /\p{White_Space}+/gu;
const MARK = /\p{Mark}/u;
const EMOJI = /\p{Emoji}/u;
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;
const EXTENDED_PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
const KEYCAP_SEQUENCE = /^[#*0-9]\ufe0f?\u20e3$/u;
const GRAPHEME_SEGMENTER = new Intl.Segmenter("en", { granularity: "grapheme" });

function invalid(message = "tree table argument is invalid") {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function enterRecord(value, expectedKeys, name, active) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be a plain object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be a plain object`);
  }
  if (active.has(value)) throw invalid("tree table contains a cycle");
  active.add(value);

  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key) => typeof key !== "string" || !expectedKeys.includes(key))
  ) {
    active.delete(value);
    throw invalid(invalidKeysMessage(name, keys, expectedKeys));
  }

  const result = {};
  for (const key of expectedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      active.delete(value);
      throw invalid(`${name} has invalid properties`);
    }
    result[key] = descriptor.value;
  }
  return result;
}

function leave(value, active) {
  active.delete(value);
}

function enterArray(value, minimum, maximum, name, active) {
  if (!Array.isArray(value)) throw invalid(`${name} must be an array`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Array.prototype && prototype !== null) {
    throw invalid(`${name} must be an array`);
  }
  if (active.has(value)) throw invalid("tree table contains a cycle");
  active.add(value);

  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  if (
    !lengthDescriptor ||
    lengthDescriptor.enumerable ||
    !Object.hasOwn(lengthDescriptor, "value")
  ) {
    active.delete(value);
    throw invalid(`${name} must be a dense array`);
  }
  const length = lengthDescriptor.value;
  if (
    !Number.isSafeInteger(length) ||
    length < minimum ||
    length > maximum
  ) {
    active.delete(value);
    throw invalid(`${name} has invalid length`);
  }

  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== length + 1 ||
    keys.some(
      (key) =>
        typeof key !== "string" ||
        (key !== "length" &&
          (!/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= length)),
    )
  ) {
    active.delete(value);
    throw invalid(`${name} must be a dense array`);
  }

  const result = new Array(length);
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      active.delete(value);
      throw invalid(`${name} must be a dense array`);
    }
    result[index] = descriptor.value;
  }
  return result;
}

function nonEmptyString(value, name) {
  if (typeof value !== "string" || value.length === 0) {
    throw invalid(`${name} must be a non-empty string`);
  }
  return value;
}

function cleanText(value) {
  let text = value.replace(WHITE_SPACE, " ");
  if (text.startsWith(" ")) text = text.slice(1);
  if (text.endsWith(" ")) text = text.slice(0, -1);

  let cleaned = "";
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cleaned += text[index] + text[index + 1];
        index += 1;
      } else {
        cleaned += "\ufffd";
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      cleaned += "\ufffd";
      continue;
    }
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      cleaned += "\ufffd";
    } else {
      cleaned += text[index];
    }
  }
  return cleaned;
}

function validateColumn(value, index, active) {
  if (typeof value === "string") {
    return { title: cleanText(nonEmptyString(value, `columns[${index}]`)), align: "left" };
  }
  const checked = enterRecord(
    value,
    ["title", "align"],
    `columns[${index}]`,
    active,
  );
  try {
    const title = cleanText(
      nonEmptyString(checked.title, `columns[${index}].title`),
    );
    if (!ALIGNMENTS.has(checked.align)) {
      throw invalid(`columns[${index}].align is invalid`);
    }
    return { title, align: checked.align };
  } finally {
    leave(value, active);
  }
}

function validateCell(value, name, active) {
  if (typeof value === "string") {
    return { markdown: false, text: cleanText(value) };
  }
  const checked = enterRecord(value, ["markdown"], name, active);
  try {
    return {
      markdown: true,
      text: cleanText(nonEmptyString(checked.markdown, `${name}.markdown`)),
    };
  } finally {
    leave(value, active);
  }
}

function validateRow(value, depth, columnCount, state) {
  if (depth > MAX_DEPTH) throw invalid("tree table has too many levels");
  state.count += 1;
  if (state.count > MAX_ROWS) throw invalid("tree table has too many rows");

  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("row must be a plain object");
  }
  const keys = Reflect.ownKeys(value);
  const expectedKeys =
    keys.length === 1 && keys[0] === "cells"
      ? ["cells"]
      : ["cells", "children"];
  const checked = enterRecord(value, expectedKeys, "row", state.active);
  try {
    const suppliedCells = enterArray(
      checked.cells,
      columnCount,
      columnCount,
      "row.cells",
      state.active,
    );
    let cells;
    try {
      cells = suppliedCells.map((cell, index) =>
        validateCell(cell, `row.cells[${index}]`, state.active),
      );
    } finally {
      leave(checked.cells, state.active);
    }

    let children = [];
    if (expectedKeys.length === 2) {
      const suppliedChildren = enterArray(
        checked.children,
        0,
        MAX_ROWS,
        "row.children",
        state.active,
      );
      try {
        children = suppliedChildren.map((child) =>
          validateRow(child, depth + 1, columnCount, state),
        );
      } finally {
        leave(checked.children, state.active);
      }
    }
    return { cells, children };
  } finally {
    leave(value, state.active);
  }
}

function validateTable(table) {
  const active = new WeakSet();
  const checked = enterRecord(table, ["columns", "rows"], "table", active);
  try {
    const suppliedColumns = enterArray(
      checked.columns,
      1,
      MAX_COLUMNS,
      "table.columns",
      active,
    );
    let columns;
    try {
      columns = suppliedColumns.map((column, index) =>
        validateColumn(column, index, active),
      );
    } finally {
      leave(checked.columns, active);
    }

    const suppliedRows = enterArray(
      checked.rows,
      0,
      MAX_ROWS,
      "table.rows",
      active,
    );
    let rows;
    try {
      const state = { active, count: 0 };
      rows = suppliedRows.map((row) =>
        validateRow(row, 1, columns.length, state),
      );
    } finally {
      leave(checked.rows, active);
    }
    return { columns, rows };
  } finally {
    leave(table, active);
  }
}

function validateFormatOptions(options) {
  const active = new WeakSet();
  const checked = enterRecord(options, ["format"], "options", active);
  try {
    if (!FORMATS.has(checked.format)) throw invalid("format is invalid");
    return checked.format;
  } finally {
    leave(options, active);
  }
}

function escapeMarkdownText(text) {
  let escaped = "";
  for (const character of text) {
    if (character === "&") escaped += "&amp;";
    else if (character === "<") escaped += "&lt;";
    else if (character === ">") escaped += "&gt;";
    else if (MARKDOWN_SPECIAL.has(character)) escaped += `\\${character}`;
    else escaped += character;
  }
  return escaped;
}

function escapeMarkdownPipes(text) {
  let escaped = "";
  let precedingBackslashes = 0;
  for (const character of text) {
    if (character === "|") {
      if (precedingBackslashes % 2 === 0) escaped += "\\";
      escaped += "|";
      precedingBackslashes = 0;
    } else {
      escaped += character;
      precedingBackslashes = character === "\\" ? precedingBackslashes + 1 : 0;
    }
  }
  return escaped;
}

function treePrefix(ancestorLast, isLast, format) {
  const blank = format === "markdown" ? "&nbsp;" : " ";
  let prefix = "";
  for (const ancestorIsLast of ancestorLast) {
    prefix += ancestorIsLast ? blank.repeat(3) : `│${blank.repeat(2)}`;
  }
  return `${prefix}${isLast ? "└" : "├"}─${blank}`;
}

function flattenRows(rows, format) {
  const result = [];
  const pending = [];
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    pending.push({
      row: rows[index],
      depth: 1,
      isLast: index === rows.length - 1,
      ancestorLast: [],
    });
  }

  while (pending.length > 0) {
    const entry = pending.pop();
    const prefix =
      entry.depth === 1
        ? ""
        : treePrefix(entry.ancestorLast, entry.isLast, format);
    result.push({ row: entry.row, prefix });

    const childAncestorLast =
      entry.depth === 1
        ? []
        : [...entry.ancestorLast, entry.isLast];
    for (let index = entry.row.children.length - 1; index >= 0; index -= 1) {
      pending.push({
        row: entry.row.children[index],
        depth: entry.depth + 1,
        isLast: index === entry.row.children.length - 1,
        ancestorLast: childAncestorLast,
      });
    }
  }
  return result;
}

function markdownCell(cell) {
  return cell.markdown
    ? escapeMarkdownPipes(cell.text)
    : escapeMarkdownText(cell.text);
}

function renderMarkdown(table) {
  const lines = [];
  lines.push(`| ${table.columns.map((column) => escapeMarkdownText(column.title)).join(" | ")} |`);
  lines.push(
    `| ${table.columns
      .map((column) => (column.align === "right" ? "---:" : "---"))
      .join(" | ")} |`,
  );

  for (const { row, prefix } of flattenRows(table.rows, "markdown")) {
    const cells = row.cells.map(markdownCell);
    cells[0] = prefix + cells[0];
    lines.push(`| ${cells.join(" | ")} |`);
  }
  return `${lines.join("\n")}\n`;
}

function isEmojiGrapheme(grapheme) {
  return (
    EMOJI_PRESENTATION.test(grapheme) ||
    KEYCAP_SEQUENCE.test(grapheme) ||
    (grapheme.includes("\ufe0f") && EMOJI.test(grapheme)) ||
    (grapheme.includes("\u200d") && EXTENDED_PICTOGRAPHIC.test(grapheme))
  );
}

function isWideCodePoint(codePoint) {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    codePoint === 0x2329 ||
    codePoint === 0x232a ||
    (codePoint >= 0x2630 && codePoint <= 0x2637) ||
    (codePoint >= 0x268a && codePoint <= 0x268f) ||
    (codePoint >= 0x2e80 && codePoint <= 0x303e) ||
    (codePoint >= 0x3040 && codePoint <= 0x3247) ||
    (codePoint >= 0x3250 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4dc0 && codePoint <= 0x4dff) ||
    (codePoint >= 0x4e00 && codePoint <= 0xa4c6) ||
    (codePoint >= 0xa960 && codePoint <= 0xa97c) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6b) ||
    (codePoint >= 0xff01 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x16fe0 && codePoint <= 0x16ff1) ||
    (codePoint >= 0x17000 && codePoint <= 0x18dff) ||
    (codePoint >= 0x1aff0 && codePoint <= 0x1afff) ||
    (codePoint >= 0x1b000 && codePoint <= 0x1b2ff) ||
    (codePoint >= 0x1d300 && codePoint <= 0x1d356) ||
    (codePoint >= 0x1d360 && codePoint <= 0x1d376) ||
    (codePoint >= 0x1f200 && codePoint <= 0x1f251) ||
    (codePoint >= 0x1f260 && codePoint <= 0x1f265) ||
    (codePoint >= 0x20000 && codePoint <= 0x2fffd) ||
    (codePoint >= 0x30000 && codePoint <= 0x3fffd)
  );
}

function graphemeWidth(grapheme) {
  if (isEmojiGrapheme(grapheme)) return 2;
  let hasBase = false;
  for (const character of grapheme) {
    const codePoint = character.codePointAt(0);
    if (
      MARK.test(character) ||
      codePoint === 0x200c ||
      codePoint === 0x200d ||
      (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
      (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
    ) {
      continue;
    }
    hasBase = true;
    if (isWideCodePoint(codePoint)) return 2;
  }
  return hasBase ? 1 : 0;
}

export function displayWidth(text) {
  if (typeof text !== "string") throw invalid("text must be a string");
  let width = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
    width += graphemeWidth(segment);
  }
  return width;
}

function renderText(table) {
  const flattened = flattenRows(table.rows, "text");
  const rows = [
    table.columns.map((column) => column.title),
    ...flattened.map(({ row, prefix }) => {
      const cells = row.cells.map((cell) => cell.text);
      cells[0] = prefix + cells[0];
      return cells;
    }),
  ];
  const widths = table.columns.map((_, columnIndex) =>
    rows.reduce(
      (maximum, row) => Math.max(maximum, displayWidth(row[columnIndex])),
      0,
    ),
  );

  const lines = rows.map((row) => {
    const cells = row.map((cell, columnIndex) => {
      const padding = " ".repeat(widths[columnIndex] - displayWidth(cell));
      return table.columns[columnIndex].align === "right"
        ? padding + cell
        : cell + padding;
    });
    return cells.join("  ").replace(/ +$/u, "");
  });
  return `${lines.join("\n")}\n`;
}

export function renderTreeTable(table, options) {
  try {
    const format = validateFormatOptions(options);
    const checked = validateTable(table);
    return format === "markdown" ? renderMarkdown(checked) : renderText(checked);
  } catch (error) {
    if (error?.code === "INVALID_ARGUMENT") throw error;
    throw invalid();
  }
}
