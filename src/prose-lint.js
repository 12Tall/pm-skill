export const PROSE_LIMIT = 120;

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

export function findLongProse(markdown, { limit = PROSE_LIMIT } = {}) {
  if (typeof markdown !== "string") {
    throw invalid("markdown must be a string");
  }
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw invalid("limit must be a positive safe integer");
  }

  const findings = [];
  let inFence = false;
  let paragraph = "";
  let paragraphLine = null;

  function finishParagraph() {
    if (paragraphLine === null) return;
    const length = [...paragraph].length;
    if (
      length > limit &&
      !paragraph.endsWith("?") &&
      !paragraph.endsWith("？")
    ) {
      findings.push({ line: paragraphLine, length });
    }
    paragraph = "";
    paragraphLine = null;
  }

  const lines = markdown.split(/\r?\n/u);
  let start = 0;
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end !== -1) start = end + 1;
  }
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*(```|~~~)/u.test(line)) {
      finishParagraph();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^\s*\|/u.test(line)) {
      finishParagraph();
      const cells = line.trim().replace(/^\|/u, "").replace(/(?<!\\)\|$/u, "").split(/(?<!\\)\|/u);
      if (!cells.every((cell) => /^\s*:?-+:?\s*$/u.test(cell))) {
        const longest = Math.max(...cells.map((cell) => [...cell.trim()].length));
        if (longest > limit) findings.push({ line: index + 1, length: longest });
      }
      continue;
    }
    if (/^\s*$/u.test(line) || /^\s*(#|>|<|!\[|---)/u.test(line)) {
      finishParagraph();
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s/u.test(line)) finishParagraph();

    if (paragraphLine === null) paragraphLine = index + 1;
    paragraph += line.trim();
  }

  finishParagraph();
  return findings;
}
