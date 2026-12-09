// Builds the "has invalid keys" message. Callers pass keys they already read,
// so no getter or proxy trap runs again. Only code-defined key names appear in
// the message; input key names and values are never echoed.
export function invalidKeysMessage(name, keys, required = [], optional = []) {
  const allowed = new Set([...required, ...optional]);
  const present = new Set(keys);
  const unexpected = keys.filter(
    (key) => typeof key !== "string" || !allowed.has(key),
  ).length;
  const missing = required.filter((key) => !present.has(key));
  const parts = [`${name} has invalid keys`];
  if (unexpected === 0 && missing.length === 0) return parts[0];
  if (unexpected > 0) parts.push(`unexpected: ${unexpected}`);
  if (missing.length > 0) parts.push(`missing: ${missing.join(", ")}`);
  if (required.length > 0) parts.push(`required: ${required.join(", ")}`);
  if (optional.length > 0) parts.push(`optional: ${optional.join(", ")}`);
  return parts.join("; ");
}
