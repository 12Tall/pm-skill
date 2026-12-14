const MAX_CELL_CODE_POINTS = 120;

function invalid(errors) {
  return { ok: false, errors };
}

function codePoints(value) {
  return [...value];
}

function flatten(value) {
  return value.split(/\r\n|\r|\n/u).join(" ↵ ");
}

function cell(value) {
  const escaped = flatten(value).split("|").join("\\|");
  const points = codePoints(escaped);
  if (points.length <= MAX_CELL_CODE_POINTS) return escaped;
  return `${points.slice(0, MAX_CELL_CODE_POINTS - 1).join("")}…`;
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function table(title, headers, rows) {
  const body = rows.length > 0
    ? rows.map((row) => `| ${row.map((value) => cell(value)).join(" | ")} |`)
    : [`| ${headers.map((_, index) => index === 0 ? "（无）" : "").join(" | ")} |`];
  return [
    `## ${title}`,
    "",
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...body,
  ].join("\n");
}

export function checkClarification(input) {
  const errors = [];
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return invalid(["输入必须是对象"]);
  }

  for (const field of ["facts", "guesses", "decisions"]) {
    if (!Array.isArray(input[field])) errors.push(`${field}必须是数组`);
  }
  if (errors.length > 0) return invalid(errors);

  input.facts.forEach((fact, index) => {
    if (fact === null || typeof fact !== "object" || Array.isArray(fact)) {
      errors.push(`facts[${index}]必须是对象`);
      return;
    }
    if (!nonEmpty(fact.text)) errors.push(`facts[${index}].text不能为空`);
    if (!Array.isArray(fact.evidence) || fact.evidence.length === 0) {
      errors.push(`facts[${index}]事实缺证据，应改为推测`);
    } else if (fact.evidence.some((value) => !nonEmpty(value))) {
      errors.push(`facts[${index}].evidence必须是非空字符串数组`);
    }
  });

  input.guesses.forEach((guess, index) => {
    if (guess === null || typeof guess !== "object" || Array.isArray(guess)) {
      errors.push(`guesses[${index}]必须是对象`);
      return;
    }
    if (!nonEmpty(guess.text)) errors.push(`guesses[${index}].text不能为空`);
    if (!nonEmpty(guess.basis)) errors.push(`guesses[${index}].basis不能为空`);
  });

  input.decisions.forEach((decision, index) => {
    if (decision === null || typeof decision !== "object" || Array.isArray(decision)) {
      errors.push(`decisions[${index}]必须是对象`);
      return;
    }
    if (!nonEmpty(decision.question)) errors.push(`decisions[${index}].question不能为空`);
    if (decision.options !== undefined) {
      if (!Array.isArray(decision.options)
        || decision.options.length < 2
        || decision.options.length > 4
        || decision.options.some((value) => !nonEmpty(value))) {
        errors.push(`decisions[${index}].options须为2–4个非空字符串`);
      }
    }
    if (decision.recommended !== undefined) {
      if (!nonEmpty(decision.recommended)) {
        errors.push(`decisions[${index}].recommended不能为空`);
      } else if (!Array.isArray(decision.options)
        || !decision.options.includes(decision.recommended)) {
        errors.push(`decisions[${index}].recommended须在options中`);
      }
    }
  });

  if (errors.length > 0) return invalid(errors);

  const markdown = [
    table("已核实事实", ["事实", "证据"], input.facts.map((fact) => [
      fact.text,
      fact.evidence.join("；"),
    ])),
    table("推测", ["推测", "依据"], input.guesses.map((guess) => [guess.text, guess.basis])),
    table("待你决定", ["问题", "选项", "建议"], input.decisions.map((decision) => [
      decision.question,
      decision.options?.join("；") ?? "",
      decision.recommended ?? "",
    ])),
  ].join("\n\n");
  return { ok: true, markdown };
}
