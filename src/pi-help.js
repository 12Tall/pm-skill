import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";

const successfulProbes = new Set();

export function declaredOptions(helpText) {
  const declared = new Set();
  for (const line of helpText.split(/\r?\n/u)) {
    const match = line.match(/^\s*(-[^\s].*?)(?:\s{2,}|$)/u);
    if (!match) continue;
    for (const part of match[1].split(",")) {
      const token = part.trim().split(/[\s=<[]/u)[0];
      if (/^--?[A-Za-z0-9][A-Za-z0-9-]*$/u.test(token)) declared.add(token);
    }
  }
  return declared;
}

export function requiredPiOptions(argv) {
  const required = [];
  const seen = new Set();
  for (const item of argv) {
    if (item === "--") break;
    if (!item.startsWith("-") || seen.has(item)) continue;
    seen.add(item);
    required.push(item);
  }
  return required;
}

export function probePiOptions(
  piPath,
  required,
  { spawnSyncImpl = spawnSync } = {},
) {
  let cacheKey;
  try {
    const resolved = realpathSync(piPath);
    const stat = statSync(resolved);
    cacheKey = `${resolved}\0${stat.mtimeMs}\0${stat.size}\0${required.join(" ")}`;
  } catch (error) {
    return {
      ok: false,
      missing: [...required],
      detail: `pi --help failed: ${error?.message ?? String(error)}`,
    };
  }

  if (successfulProbes.has(cacheKey)) return { ok: true };

  let help;
  try {
    help = spawnSyncImpl(piPath, ["--help"], {
      encoding: "utf8",
      timeout: 15000,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
  } catch (error) {
    return {
      ok: false,
      missing: [...required],
      detail: `pi --help failed: ${error?.message ?? String(error)}`,
    };
  }

  if (help.error || help.status !== 0 || help.signal != null) {
    const detail = help.error?.message
      ?? `${help.stderr ?? ""}`.trim().split(/\r?\n/u)[0]
      ?? "";
    return {
      ok: false,
      missing: [...required],
      detail: `pi --help failed (exit ${help.status ?? "none"}, signal ${help.signal ?? "none"}): ${detail}`,
    };
  }

  const declared = declaredOptions(`${help.stdout ?? ""}\n${help.stderr ?? ""}`);
  const missing = required.filter((option) => !declared.has(option));
  if (missing.length > 0) {
    return {
      ok: false,
      missing,
      detail: `installed pi lacks options: ${missing.join(", ")}`,
    };
  }

  successfulProbes.add(cacheKey);
  return { ok: true };
}
