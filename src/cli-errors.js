// Builds CLI argument error messages using only code-defined command and
// option names; user-supplied tokens and values are never echoed.
function normalizeNames(items, prefix = "") {
  if (
    items == null ||
    typeof items === "string" ||
    typeof items[Symbol.iterator] !== "function"
  ) {
    return [];
  }
  const seen = new Set();
  const list = [];
  for (const item of items) {
    if (typeof item !== "string" || item.length === 0) continue;
    const label = prefix && !item.startsWith(prefix) ? `${prefix}${item}` : item;
    if (prefix && label === prefix) continue;
    if (!seen.has(label)) {
      seen.add(label);
      list.push(label);
    }
  }
  return list;
}

export function unknownCommandMessage(
  allowedCommands = [],
  prefix = "unknown command",
) {
  const list = normalizeNames(allowedCommands);
  return list.length > 0 ? `${prefix}; allowed: ${list.join(", ")}` : prefix;
}

export function unknownOptionMessage(
  allowedOptions = [],
  prefix = "unknown option",
) {
  const list = normalizeNames(allowedOptions, "--");
  return list.length > 0
    ? `${prefix}; allowed: ${list.join(", ")}`
    : `${prefix}; allowed: none`;
}

export function missingOptionMessage(
  missingOptions = [],
  prefix = "required option is missing",
) {
  const list = normalizeNames(missingOptions, "--");
  return list.length > 0 ? `${prefix}; missing: ${list.join(", ")}` : prefix;
}
