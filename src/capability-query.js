import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CAPABILITIES, CONSENT, EFFECTS, ROLES } from "./capabilities.js";

export const SKILL_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function commandPath(relativePath) {
  return `${SKILL_ROOT}/${relativePath}`;
}

export function listRoles({ all = false } = {}) {
  return {
    skillRoot: SKILL_ROOT,
    roles: ROLES.filter((role) => all || !role.selfOnly).map((role) => ({
      id: role.id,
      title: role.title,
      when: role.when,
      card: commandPath(role.card),
      capabilities: CAPABILITIES.filter((capability) => capability.role === role.id).length,
    })),
    effects: { ...EFFECTS },
    consent: { ...CONSENT },
    next: `node ${SKILL_ROOT}/src/roles-cli.js caps --role ROLE`,
  };
}

export function listCapabilities(roleId) {
  const role = ROLES.find((candidate) => candidate.id === roleId);
  if (!role) {
    throw invalid(`unknown role; allowed: ${ROLES.map(({ id }) => id).join(", ")}`);
  }
  return {
    role: {
      id: role.id,
      title: role.title,
      when: role.when,
      selfOnly: role.selfOnly,
      card: commandPath(role.card),
    },
    capabilities: CAPABILITIES.filter((capability) => capability.role === roleId)
      .map((capability) => ({
        id: capability.id,
        summary: capability.summary,
        effect: capability.effect,
        consent: capability.consent,
        mcp: capability.mcp,
      })),
    next: `node ${SKILL_ROOT}/src/roles-cli.js cap --id ID`,
  };
}

export function describeCapability(id) {
  const capability = CAPABILITIES.find((candidate) => candidate.id === id);
  if (!capability) throw invalid("unknown capability");

  const { entry } = capability;
  const external = entry.path === null;
  const base = external ? `${entry.tool} ${entry.command}` : `node ${commandPath(entry.path)}`;
  const run = external
    ? `${base}${entry.args ? ` ${entry.args}` : ""}`
    : entry.args === null
      ? null
      : `${base}${entry.command ? ` ${entry.command}` : ""}${entry.args ? ` ${entry.args}` : ""}`;

  return {
    id: capability.id,
    role: capability.role,
    summary: capability.summary,
    effect: capability.effect,
    effectMeaning: EFFECTS[capability.effect],
    consent: capability.consent,
    consentMeaning: CONSENT[capability.consent],
    run,
    help: external ? `${base} --help` : entry.args === null ? null : `${base} --help`,
    mcp: capability.mcp,
    doc: commandPath(capability.doc),
  };
}

function cell(value) {
  const text = value === null ? "—" : String(value);
  return text.replaceAll("\n", " ").replaceAll("|", "\\|");
}

function table(headers, rows) {
  const header = `| ${headers.map(cell).join(" | ")} |`;
  const separator = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${row.map(cell).join(" | ")} |`);
  return `${[header, separator, ...body].join("\n")}\n`;
}

export function toMarkdown(kind, payload) {
  if (kind === "roles") {
    return table(
      ["角色", "名称", "何时用", "能力数"],
      payload.roles.map((role) => [role.id, role.title, role.when, role.capabilities]),
    );
  }
  if (kind === "caps") {
    return table(
      ["能力", "摘要", "作用", "同意", "MCP"],
      payload.capabilities.map((capability) => [
        capability.id,
        capability.summary,
        capability.effect,
        capability.consent,
        capability.mcp,
      ]),
    );
  }
  if (kind === "cap") {
    return table(
      ["字段", "值"],
      Object.entries(payload).map(([key, value]) => [key, value]),
    );
  }
  throw invalid("unknown markdown kind");
}
