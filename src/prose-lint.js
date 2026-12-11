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
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*(```|~~~)/u.test(line)) {
      finishParagraph();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^\s*$/u.test(line) || /^\s*(\||#|>|<|!\[|---)/u.test(line)) {
      finishParagraph();
      continue;
    }

    if (paragraphLine === null) paragraphLine = index + 1;
    paragraph += line.trim();
  }

  finishParagraph();
  return findings;
}
