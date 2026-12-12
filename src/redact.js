// Masks common secret shapes and bounds text size before it is stored or
// shown by the usage log and the monitor. Pure functions; no I/O.
//
// This is a best-effort filter for well-known token formats, not a guarantee
// that no secret survives.

const MASK = "[REDACTED]";

const PATTERNS = Object.freeze([
  // PEM private keys (whole block).
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  // Authorization headers.
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g,
  // Provider token prefixes.
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
]);

// key=value / "key": "value" where the key names a secret.
const SECRET_FIELD =
  /("?(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}&]+)/gi;

export function redactText(value) {
  let text = String(value ?? "");
  for (const pattern of PATTERNS) text = text.replace(pattern, MASK);
  return text.replace(SECRET_FIELD, (_, key) => `${key}${MASK}`);
}

// Redacts, then cuts to at most maxBytes of UTF-8 without splitting a
// character; appends "…" when cut (the ellipsis counts toward the limit).
export function excerpt(value, maxBytes = 2048) {
  const text = redactText(typeof value === "string" ? value : safeJson(value));
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const limit = Math.max(0, maxBytes - Buffer.byteLength("…", "utf8"));
  let used = 0;
  let out = "";
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (used + size > limit) break;
    out += char;
    used += size;
  }
  return `${out}…`;
}

function safeJson(value) {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch {
    return "[unserializable]";
  }
}

export const REDACTION_MASK = MASK;
