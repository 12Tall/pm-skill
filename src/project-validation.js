import { invalidKeysMessage } from "./key-errors.js";
import { TASK_KINDS } from "./task-models.js";

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const INPUT_KINDS = new Set(["user", "observation"]);
const CERTAINTIES = new Set(["confirmed", "observed", "proposed"]);
const NODE_STATES = new Set([
  "planned",
  "in_progress",
  "blocked",
  "done",
  "cancelled",
]);
const WORKLOAD_POINTS = new Set([1, 2, 3, 5, 8]);
const INTAKE_DISPOSITIONS = new Set(["pending", "accepted", "deferred"]);
const INPUT_LABELS = new Set(["feature", "bug", "docs", "question", "other"]);
const LABEL_ACTORS = new Set(["agent", "user"]);
const LEDGER_KINDS = new Set(["issue", "risk"]);
const CONSTRAINT_ADD_STATUSES = new Set(["proposed", "confirmed"]);
const CONSTRAINT_STATUSES = new Set(["proposed", "confirmed", "retired"]);
const REVIEW_CLASSIFICATIONS = new Set([
  "implementation-defect",
  "test-expectation-wrong",
  "requirement-undecided",
  "environment",
]);
const REVIEW_DECISIONS = new Set([
  "fix-implementation",
  "fix-test",
  "ask-user",
  "fix-environment",
]);
const REVIEW_STATES = new Set(["resolved"]);
const VERIFICATION_RESULTS = new Set(["pass", "fail", "not-run"]);
const TASK_KIND_SET = new Set(TASK_KINDS);
const DOCUMENT_KINDS = new Set([
  "task",
  "review",
  "checkpoint",
  "report",
  "note",
  "file",
]);
const DOCUMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const FORBIDDEN_OWNER_CHARACTERS =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

function hasUnpairedSurrogate(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!Number.isInteger(next) || next < 0xdc00 || next > 0xdfff) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function plainObject(value, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be a plain object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be a plain object`);
  }
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string" ||
      !descriptor?.enumerable ||
      !("value" in descriptor)
    ) {
      throw invalid(`${name} has invalid properties`);
    }
  }
  return value;
}

function exactKeys(value, required, optional, name) {
  const keys = Reflect.ownKeys(value);
  const allowed = new Set([...required, ...optional]);
  if (
    required.some((key) => !Object.hasOwn(value, key)) ||
    keys.some((key) => typeof key !== "string" || !allowed.has(key))
  ) {
    throw invalid(invalidKeysMessage(name, keys, required, optional));
  }
}

const CHANGE_OPS = Object.freeze([
  "input.add",
  "fact.set",
  "question.add",
  "question.answer",
  "node.add",
  "node.update",
  "project.update",
  "ledger.add",
  "ledger.update",
  "ledger.close",
  "constraint.add",
  "constraint.update",
  "review.add",
  "review.update",
  "verification.add",
  "workload.propose",
  "workload.confirm",
  "workload.revoke",
  "intake.set",
  "label.set",
  "owner.set",
  "owner.clear",
  "kind.set",
  "kind.clear",
  "dependency.add",
  "dependency.remove",
  "doc.add",
  "doc.update",
  "doc.remove",
]);

function invalidOp(name) {
  return invalid(`${name}.op is invalid; allowed: ${CHANGE_OPS.join(", ")}`);
}

function normalizedText(
  value,
  name,
  maxLength,
  { empty = false, codePoints = false } = {},
) {
  if (typeof value !== "string") {
    throw invalid(`${name} must be a string`);
  }
  const normalized = value.trim();
  const length = codePoints ? Array.from(normalized).length : normalized.length;
  if ((!empty && length === 0) || length > maxLength) {
    throw invalid(`${name} has invalid length`);
  }
  return normalized;
}

export function normalizeIntakeReason(value, name = "reason") {
  if (
    typeof value !== "string" ||
    value.includes("\0") ||
    hasUnpairedSurrogate(value)
  ) {
    throw invalid(`${name} is invalid`);
  }
  return normalizedText(value, name, 4000);
}

export function normalizeOwnerLabel(value, name = "owner") {
  if (
    typeof value !== "string" ||
    FORBIDDEN_OWNER_CHARACTERS.test(value) ||
    hasUnpairedSurrogate(value)
  ) {
    throw invalid(`${name} is invalid`);
  }
  const normalized = value.trim();
  const length = Array.from(normalized).length;
  if (length < 1 || length > 200) {
    throw invalid(`${name} has invalid length`);
  }
  return normalized;
}

function nonEmptyText(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid(`${name} must be a non-empty string`);
  }
  return value.trim();
}

function originalText(value, name, maxLength) {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > maxLength
  ) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function entityId(value, name) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function nullableId(value, name) {
  return value === null ? null : entityId(value, name);
}

function documentId(value, name) {
  if (typeof value !== "string" || !DOCUMENT_ID_PATTERN.test(value)) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function documentTitle(value, name) {
  if (typeof value !== "string" || hasUnpairedSurrogate(value)) {
    throw invalid(`${name} is invalid`);
  }
  const normalized = value.trim();
  const length = Array.from(normalized).length;
  if (length < 1 || length > 300) throw invalid(`${name} has invalid length`);
  return normalized;
}

function documentBody(value, name) {
  if (
    typeof value !== "string" ||
    hasUnpairedSurrogate(value) ||
    Buffer.byteLength(value, "utf8") > 1_000_000
  ) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function documentPath(value, name) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 1024 ||
    value.includes("\0") ||
    value.includes("\\") ||
    value.startsWith("/") ||
    value.split("/").some((segment) => segment.length === 0 || segment === "..")
  ) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function sha256(value, name) {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function nonNegativeSafeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function validateDocumentPatch(value, name) {
  plainObject(value, name);
  exactKeys(
    value,
    [],
    ["title", "body", "nodeId", "inputId", "sha256", "bytes"],
    name,
  );
  if (Reflect.ownKeys(value).length === 0) {
    throw invalid(`${name} must not be empty`);
  }
  if (Object.hasOwn(value, "sha256") !== Object.hasOwn(value, "bytes")) {
    throw invalid(`${name}.sha256 and ${name}.bytes must appear together`);
  }
  if (
    Object.hasOwn(value, "body") &&
    (Object.hasOwn(value, "sha256") || Object.hasOwn(value, "bytes"))
  ) {
    throw invalid(`${name} has invalid document fields`);
  }
  const result = {};
  if (Object.hasOwn(value, "title")) {
    result.title = documentTitle(value.title, `${name}.title`);
  }
  if (Object.hasOwn(value, "body")) {
    result.body = documentBody(value.body, `${name}.body`);
  }
  if (Object.hasOwn(value, "nodeId")) {
    result.nodeId = nullableId(value.nodeId, `${name}.nodeId`);
  }
  if (Object.hasOwn(value, "inputId")) {
    result.inputId = nullableId(value.inputId, `${name}.inputId`);
  }
  if (Object.hasOwn(value, "sha256")) {
    result.sha256 = sha256(value.sha256, `${name}.sha256`);
    result.bytes = nonNegativeSafeInteger(value.bytes, `${name}.bytes`);
  }
  return result;
}

function positiveSafeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw invalid(`${name} must be a positive safe integer`);
  }
  return value;
}

function enumValue(value, allowed, name) {
  if (typeof value !== "string" || !allowed.has(value)) {
    throw invalid(`${name} is invalid; allowed: ${[...allowed].join(", ")}`);
  }
  return value;
}

export function validateIntakeDisposition(value, name = "disposition") {
  return enumValue(value, INTAKE_DISPOSITIONS, name);
}

export function validateInputLabel(value, name = "label") {
  return enumValue(value, INPUT_LABELS, name);
}

export function validateLabelActor(value, name = "by") {
  return enumValue(value, LABEL_ACTORS, name);
}

function denseDataArray(value, name, { minimum = 0, maximum } = {}) {
  if (!Array.isArray(value)) {
    throw invalid(`${name} must be an array`);
  }
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  if (!lengthDescriptor || !("value" in lengthDescriptor)) {
    throw invalid(`${name} must be a data array`);
  }
  const length = lengthDescriptor.value;
  if (
    !Number.isSafeInteger(length) ||
    length < minimum ||
    (maximum !== undefined && length > maximum)
  ) {
    throw invalid(`${name} has invalid length`);
  }

  const keys = Reflect.ownKeys(value);
  if (keys.length !== length + 1) {
    throw invalid(`${name} must be a dense data array`);
  }
  const result = new Array(length);
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      throw invalid(`${name} must be a dense data array`);
    }
    result[index] = descriptor.value;
  }
  for (const key of keys) {
    if (key === "length") continue;
    if (
      typeof key !== "string" ||
      !/^(0|[1-9][0-9]*)$/.test(key) ||
      Number(key) >= length
    ) {
      throw invalid(`${name} has invalid properties`);
    }
  }
  return result;
}

function idArray(value, name, maximum) {
  const values = denseDataArray(value, name, { maximum });
  const result = values.map((id, index) => entityId(id, `${name}[${index}]`));
  if (new Set(result).size !== result.length) {
    throw invalid(`${name} contains duplicate ids`);
  }
  return result;
}

function questionIds(value, name) {
  return idArray(value, name, 50);
}

function intakeNodeIds(value, name, disposition) {
  const values = denseDataArray(value, name, {
    minimum: disposition === "accepted" ? 1 : 0,
    maximum: 100,
  });
  const result = values.map((id, index) => entityId(id, `${name}[${index}]`));
  if (
    new Set(result).size !== result.length ||
    (disposition !== "accepted" && result.length !== 0)
  ) {
    throw invalid(`${name} is invalid`);
  }
  return result;
}

function ledgerNodeIds(value, name) {
  return idArray(value, name, 100);
}

function constraintIds(value, name) {
  return idArray(value, name, 100);
}

function constraintText(value, name, maximum = 4000, options = {}) {
  return normalizedText(value, name, maximum, { codePoints: true, ...options });
}

function nullableConstraintText(value, name) {
  return value === null ? null : constraintText(value, name);
}

function nullableSha(value, name) {
  if (value === null) return null;
  if (typeof value !== "string" || !SHA_PATTERN.test(value)) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function integer(value, name) {
  if (!Number.isSafeInteger(value)) {
    throw invalid(`${name} must be a safe integer`);
  }
  return value;
}

function validReviewDecision(classification, decision) {
  if (classification === "implementation-defect") return decision === "fix-implementation";
  if (classification === "environment") return decision === "fix-environment";
  return decision === "fix-test" || decision === "ask-user";
}

function validateConstraintPatch(value, name) {
  plainObject(value, name);
  exactKeys(value, [], [
    "title", "rule", "scope", "forbidden", "verification", "status",
    "confirmedInputId", "nodeIds",
  ], name);
  if (Reflect.ownKeys(value).length === 0) throw invalid(`${name} must not be empty`);
  const result = {};
  for (const field of ["rule", "scope", "forbidden", "verification"]) {
    if (Object.hasOwn(value, field)) {
      result[field] = constraintText(value[field], `${name}.${field}`);
    }
  }
  if (Object.hasOwn(value, "title")) {
    result.title = constraintText(value.title, `${name}.title`, 200);
  }
  if (Object.hasOwn(value, "status")) {
    result.status = enumValue(value.status, CONSTRAINT_STATUSES, `${name}.status`);
  }
  if (Object.hasOwn(value, "confirmedInputId")) {
    result.confirmedInputId = entityId(value.confirmedInputId, `${name}.confirmedInputId`);
  }
  if (Object.hasOwn(value, "nodeIds")) {
    result.nodeIds = constraintIds(value.nodeIds, `${name}.nodeIds`);
  }
  if (result.status !== "confirmed" && Object.hasOwn(result, "confirmedInputId") &&
      Object.hasOwn(result, "status")) {
    throw invalid(`${name}.confirmedInputId requires confirmed status`);
  }
  return result;
}

function validateReviewPatch(value, name) {
  plainObject(value, name);
  exactKeys(value, [], [
    "classification", "decision", "state", "fixSha", "evidence", "platform",
  ], name);
  if (Reflect.ownKeys(value).length === 0) throw invalid(`${name} must not be empty`);
  const result = {};
  if (Object.hasOwn(value, "classification")) {
    result.classification = enumValue(
      value.classification,
      REVIEW_CLASSIFICATIONS,
      `${name}.classification`,
    );
  }
  if (Object.hasOwn(value, "decision")) {
    result.decision = enumValue(value.decision, REVIEW_DECISIONS, `${name}.decision`);
  }
  if (Object.hasOwn(value, "state")) {
    result.state = enumValue(value.state, REVIEW_STATES, `${name}.state`);
  }
  if (Object.hasOwn(value, "fixSha")) {
    result.fixSha = nullableSha(value.fixSha, `${name}.fixSha`);
  }
  if (Object.hasOwn(value, "evidence")) {
    result.evidence = constraintText(value.evidence, `${name}.evidence`, 4000, { empty: true });
  }
  if (Object.hasOwn(value, "platform")) {
    result.platform = nullableConstraintText(value.platform, `${name}.platform`);
  }
  if (Object.hasOwn(result, "classification") && Object.hasOwn(result, "decision") &&
      !validReviewDecision(result.classification, result.decision)) {
    throw invalid(`${name} classification and decision conflict`);
  }
  return result;
}

function validateLedgerPatch(value, name) {
  plainObject(value, name);
  exactKeys(value, [], ["title", "description", "nodeIds"], name);
  if (Reflect.ownKeys(value).length === 0) {
    throw invalid(`${name} must not be empty`);
  }
  const result = {};
  if (Object.hasOwn(value, "title")) {
    result.title = normalizedText(value.title, `${name}.title`, 300);
  }
  if (Object.hasOwn(value, "description")) {
    result.description = normalizedText(
      value.description,
      `${name}.description`,
      20000,
      { empty: true },
    );
  }
  if (Object.hasOwn(value, "nodeIds")) {
    result.nodeIds = ledgerNodeIds(value.nodeIds, `${name}.nodeIds`);
  }
  return result;
}

function validateNodeFields(value, name, { patch = false } = {}) {
  const allowed = [
    "parentId",
    "title",
    "description",
    "category",
    "state",
    "acceptance",
    "evidence",
    "inputId",
    "questionIds",
  ];
  plainObject(value, name);
  exactKeys(value, patch ? [] : ["title"], allowed, name);
  if (patch && Reflect.ownKeys(value).length === 0) {
    throw invalid(`${name} must not be empty`);
  }

  const result = {};
  if (Object.hasOwn(value, "parentId")) {
    result.parentId = nullableId(value.parentId, `${name}.parentId`);
  } else if (!patch) {
    result.parentId = null;
  }
  if (Object.hasOwn(value, "title")) {
    result.title = normalizedText(value.title, `${name}.title`, 300);
  }
  if (Object.hasOwn(value, "description")) {
    result.description = normalizedText(
      value.description,
      `${name}.description`,
      20000,
      { empty: true },
    );
  } else if (!patch) {
    result.description = "";
  }
  if (Object.hasOwn(value, "category")) {
    result.category = normalizedText(value.category, `${name}.category`, 80);
  } else if (!patch) {
    result.category = "general";
  }
  if (Object.hasOwn(value, "state")) {
    result.state = enumValue(value.state, NODE_STATES, `${name}.state`);
  } else if (!patch) {
    result.state = "planned";
  }
  if (Object.hasOwn(value, "acceptance")) {
    result.acceptance = normalizedText(
      value.acceptance,
      `${name}.acceptance`,
      4000,
      { empty: true },
    );
  } else if (!patch) {
    result.acceptance = "";
  }
  if (Object.hasOwn(value, "evidence")) {
    result.evidence = normalizedText(
      value.evidence,
      `${name}.evidence`,
      4000,
      { empty: true },
    );
  } else if (!patch) {
    result.evidence = "";
  }
  if (Object.hasOwn(value, "inputId")) {
    result.inputId = nullableId(value.inputId, `${name}.inputId`);
  } else if (!patch) {
    result.inputId = null;
  }
  if (Object.hasOwn(value, "questionIds")) {
    result.questionIds = questionIds(value.questionIds, `${name}.questionIds`);
  } else if (!patch) {
    result.questionIds = [];
  }
  return result;
}

function validateChange(value, index) {
  const name = `batch.changes[${index}]`;
  plainObject(value, name);
  if (!Object.hasOwn(value, "op") || typeof value.op !== "string") {
    throw invalidOp(name);
  }

  switch (value.op) {
    case "input.add":
      exactKeys(value, ["op", "id", "kind", "text", "source"], [], name);
      return {
        op: value.op,
        id: entityId(value.id, `${name}.id`),
        kind: enumValue(value.kind, INPUT_KINDS, `${name}.kind`),
        text: originalText(value.text, `${name}.text`, 100000),
        source: normalizedText(value.source, `${name}.source`, 1000),
      };
    case "fact.set":
      exactKeys(
        value,
        ["op", "key", "value", "certainty", "inputId"],
        [],
        name,
      );
      return {
        op: value.op,
        key: entityId(value.key, `${name}.key`),
        value: normalizedText(value.value, `${name}.value`, 20000),
        certainty: enumValue(
          value.certainty,
          CERTAINTIES,
          `${name}.certainty`,
        ),
        inputId: nullableId(value.inputId, `${name}.inputId`),
      };
    case "question.add":
      exactKeys(value, ["op", "id", "text", "inputId"], [], name);
      return {
        op: value.op,
        id: entityId(value.id, `${name}.id`),
        text: normalizedText(value.text, `${name}.text`, 4000),
        inputId: entityId(value.inputId, `${name}.inputId`),
      };
    case "question.answer":
      exactKeys(
        value,
        ["op", "id", "answerInputId", "decision"],
        [],
        name,
      );
      return {
        op: value.op,
        id: entityId(value.id, `${name}.id`),
        answerInputId: entityId(
          value.answerInputId,
          `${name}.answerInputId`,
        ),
        decision: normalizedText(value.decision, `${name}.decision`, 4000),
      };
    case "node.add": {
      exactKeys(
        value,
        ["op", "id", "title"],
        [
          "parentId",
          "description",
          "category",
          "state",
          "acceptance",
          "evidence",
          "inputId",
          "questionIds",
        ],
        name,
      );
      const { op: _op, id: _id, ...fields } = value;
      return {
        op: value.op,
        id: entityId(value.id, `${name}.id`),
        ...validateNodeFields(fields, name),
      };
    }
    case "node.update":
      exactKeys(value, ["op", "id", "patch"], [], name);
      return {
        op: value.op,
        id: entityId(value.id, `${name}.id`),
        patch: validateNodeFields(value.patch, `${name}.patch`, { patch: true }),
      };
    case "project.update": {
      exactKeys(value, ["op", "patch"], [], name);
      plainObject(value.patch, `${name}.patch`);
      exactKeys(value.patch, [], ["name", "objective"], `${name}.patch`);
      if (Reflect.ownKeys(value.patch).length === 0) {
        throw invalid(`${name}.patch must not be empty`);
      }
      const patch = {};
      if (Object.hasOwn(value.patch, "name")) {
        patch.name = normalizedText(value.patch.name, `${name}.patch.name`, 200);
      }
      if (Object.hasOwn(value.patch, "objective")) {
        patch.objective = normalizedText(
          value.patch.objective,
          `${name}.patch.objective`,
          4000,
        );
      }
      return { op: value.op, patch };
    }
    case "ledger.add": {
      exactKeys(
        value,
        ["op", "id", "kind", "title", "inputId"],
        ["description", "nodeIds"],
        name,
      );
      return {
        op: value.op,
        id: entityId(value.id, `${name}.id`),
        kind: enumValue(value.kind, LEDGER_KINDS, `${name}.kind`),
        title: normalizedText(value.title, `${name}.title`, 300),
        inputId: entityId(value.inputId, `${name}.inputId`),
        description: Object.hasOwn(value, "description")
          ? normalizedText(
              value.description,
              `${name}.description`,
              20000,
              { empty: true },
            )
          : "",
        nodeIds: Object.hasOwn(value, "nodeIds")
          ? ledgerNodeIds(value.nodeIds, `${name}.nodeIds`)
          : [],
      };
    }
    case "ledger.update":
      exactKeys(value, ["op", "id", "inputId", "patch"], [], name);
      return {
        op: value.op,
        id: entityId(value.id, `${name}.id`),
        inputId: entityId(value.inputId, `${name}.inputId`),
        patch: validateLedgerPatch(value.patch, `${name}.patch`),
      };
    case "ledger.close":
      exactKeys(
        value,
        ["op", "id", "inputId", "conclusion", "evidence"],
        [],
        name,
      );
      return {
        op: value.op,
        id: entityId(value.id, `${name}.id`),
        inputId: entityId(value.inputId, `${name}.inputId`),
        conclusion: normalizedText(
          value.conclusion,
          `${name}.conclusion`,
          4000,
        ),
        evidence: normalizedText(value.evidence, `${name}.evidence`, 4000),
      };
    case "constraint.add": {
      exactKeys(
        value,
        ["op", "id", "title", "rule", "scope", "forbidden", "verification", "status", "sourceInputId"],
        ["confirmedInputId", "nodeIds"],
        name,
      );
      const status = enumValue(value.status, CONSTRAINT_ADD_STATUSES, `${name}.status`);
      const hasConfirmation = Object.hasOwn(value, "confirmedInputId");
      if (hasConfirmation !== (status === "confirmed")) {
        throw invalid(`${name}.confirmedInputId is invalid for ${name}.status`);
      }
      return {
        op: value.op,
        id: entityId(value.id, `${name}.id`),
        title: constraintText(value.title, `${name}.title`, 200),
        rule: constraintText(value.rule, `${name}.rule`),
        scope: constraintText(value.scope, `${name}.scope`),
        forbidden: constraintText(value.forbidden, `${name}.forbidden`),
        verification: constraintText(value.verification, `${name}.verification`),
        status,
        sourceInputId: entityId(value.sourceInputId, `${name}.sourceInputId`),
        confirmedInputId: hasConfirmation
          ? entityId(value.confirmedInputId, `${name}.confirmedInputId`)
          : null,
        nodeIds: Object.hasOwn(value, "nodeIds")
          ? constraintIds(value.nodeIds, `${name}.nodeIds`)
          : [],
      };
    }
    case "constraint.update":
      exactKeys(value, ["op", "id", "patch"], [], name);
      return {
        op: value.op,
        id: entityId(value.id, `${name}.id`),
        patch: validateConstraintPatch(value.patch, `${name}.patch`),
      };
    case "review.add": {
      exactKeys(
        value,
        ["op", "id", "nodeId", "test", "assertion", "classification", "decision"],
        ["constraintIds", "inputIds", "platform", "failureSha", "evidence"],
        name,
      );
      const classification = enumValue(
        value.classification,
        REVIEW_CLASSIFICATIONS,
        `${name}.classification`,
      );
      const decision = enumValue(value.decision, REVIEW_DECISIONS, `${name}.decision`);
      if (!validReviewDecision(classification, decision)) {
        throw invalid(`${name} classification and decision conflict`);
      }
      return {
        op: value.op,
        id: entityId(value.id, `${name}.id`),
        nodeId: entityId(value.nodeId, `${name}.nodeId`),
        test: constraintText(value.test, `${name}.test`),
        assertion: constraintText(value.assertion, `${name}.assertion`),
        classification,
        decision,
        constraintIds: Object.hasOwn(value, "constraintIds")
          ? constraintIds(value.constraintIds, `${name}.constraintIds`)
          : [],
        inputIds: Object.hasOwn(value, "inputIds")
          ? constraintIds(value.inputIds, `${name}.inputIds`)
          : [],
        platform: Object.hasOwn(value, "platform")
          ? nullableConstraintText(value.platform, `${name}.platform`)
          : null,
        failureSha: Object.hasOwn(value, "failureSha")
          ? nullableSha(value.failureSha, `${name}.failureSha`)
          : null,
        evidence: Object.hasOwn(value, "evidence")
          ? constraintText(value.evidence, `${name}.evidence`, 4000, { empty: true })
          : "",
      };
    }
    case "review.update":
      exactKeys(value, ["op", "id", "patch"], [], name);
      return {
        op: value.op,
        id: entityId(value.id, `${name}.id`),
        patch: validateReviewPatch(value.patch, `${name}.patch`),
      };
    case "verification.add": {
      exactKeys(
        value,
        ["op", "id", "constraintId", "artifact", "method", "result", "platform", "executor"],
        ["nodeId", "artifactSha256", "exitCode", "sha", "details"],
        name,
      );
      const result = enumValue(value.result, VERIFICATION_RESULTS, `${name}.result`);
      const hasDigest = Object.hasOwn(value, "artifactSha256");
      const hasExitCode = Object.hasOwn(value, "exitCode");
      if (result === "pass" && (!hasDigest || !hasExitCode)) {
        throw invalid(`${name} pass requires artifactSha256 and exitCode`);
      }
      return {
        op: value.op,
        id: entityId(value.id, `${name}.id`),
        constraintId: entityId(value.constraintId, `${name}.constraintId`),
        nodeId: Object.hasOwn(value, "nodeId")
          ? nullableId(value.nodeId, `${name}.nodeId`)
          : null,
        artifact: constraintText(value.artifact, `${name}.artifact`),
        artifactSha256: hasDigest
          ? sha256(value.artifactSha256, `${name}.artifactSha256`)
          : null,
        method: constraintText(value.method, `${name}.method`),
        exitCode: hasExitCode ? integer(value.exitCode, `${name}.exitCode`) : null,
        result,
        platform: constraintText(value.platform, `${name}.platform`),
        executor: constraintText(value.executor, `${name}.executor`),
        sha: Object.hasOwn(value, "sha") ? nullableSha(value.sha, `${name}.sha`) : null,
        details: Object.hasOwn(value, "details")
          ? constraintText(value.details, `${name}.details`, 4000, { empty: true })
          : "",
      };
    }
    case "workload.propose":
      exactKeys(
        value,
        ["op", "id", "nodeId", "points", "rationale"],
        [],
        name,
      );
      if (typeof value.points !== "number" || !WORKLOAD_POINTS.has(value.points)) {
        throw invalid(`${name}.points is invalid`);
      }
      return {
        op: value.op,
        id: entityId(value.id, `${name}.id`),
        nodeId: entityId(value.nodeId, `${name}.nodeId`),
        points: value.points,
        rationale: normalizedText(
          value.rationale,
          `${name}.rationale`,
          4000,
        ),
      };
    case "workload.confirm":
      exactKeys(value, ["op", "id", "inputId"], [], name);
      return {
        op: value.op,
        id: entityId(value.id, `${name}.id`),
        inputId: entityId(value.inputId, `${name}.inputId`),
      };
    case "workload.revoke":
      exactKeys(value, ["op", "id", "inputId", "reason"], [], name);
      return {
        op: value.op,
        id: entityId(value.id, `${name}.id`),
        inputId: entityId(value.inputId, `${name}.inputId`),
        reason: normalizedText(value.reason, `${name}.reason`, 4000),
      };
    case "intake.set": {
      exactKeys(
        value,
        ["op", "requestId", "disposition", "nodeIds", "reason", "inputId"],
        [],
        name,
      );
      const disposition = validateIntakeDisposition(
        value.disposition,
        `${name}.disposition`,
      );
      return {
        op: value.op,
        requestId: entityId(value.requestId, `${name}.requestId`),
        disposition,
        nodeIds: intakeNodeIds(value.nodeIds, `${name}.nodeIds`, disposition),
        reason: normalizeIntakeReason(value.reason, `${name}.reason`),
        inputId: entityId(value.inputId, `${name}.inputId`),
      };
    }
    case "label.set": {
      exactKeys(
        value,
        ["op", "inputId", "label", "by"],
        ["sourceInputId"],
        name,
      );
      const by = validateLabelActor(value.by, `${name}.by`);
      if (Object.hasOwn(value, "sourceInputId") !== (by === "user")) {
        throw invalid(`${name}.sourceInputId is invalid for ${name}.by`);
      }
      const result = {
        op: value.op,
        inputId: entityId(value.inputId, `${name}.inputId`),
        label: validateInputLabel(value.label, `${name}.label`),
        by,
      };
      if (by === "user") {
        result.sourceInputId = entityId(
          value.sourceInputId,
          `${name}.sourceInputId`,
        );
      }
      return result;
    }
    case "owner.set":
      exactKeys(value, ["op", "nodeId", "owner", "inputId"], [], name);
      return {
        op: value.op,
        nodeId: entityId(value.nodeId, `${name}.nodeId`),
        owner: normalizeOwnerLabel(value.owner, `${name}.owner`),
        inputId: entityId(value.inputId, `${name}.inputId`),
      };
    case "owner.clear":
      exactKeys(value, ["op", "nodeId", "inputId", "reason"], [], name);
      return {
        op: value.op,
        nodeId: entityId(value.nodeId, `${name}.nodeId`),
        inputId: entityId(value.inputId, `${name}.inputId`),
        reason: normalizedText(value.reason, `${name}.reason`, 4000, {
          codePoints: true,
        }),
      };
    case "kind.set":
      exactKeys(value, ["op", "nodeId", "kind", "inputId"], [], name);
      return {
        op: value.op,
        nodeId: entityId(value.nodeId, `${name}.nodeId`),
        kind: enumValue(value.kind, TASK_KIND_SET, `${name}.kind`),
        inputId: entityId(value.inputId, `${name}.inputId`),
      };
    case "kind.clear":
      exactKeys(value, ["op", "nodeId", "inputId"], [], name);
      return {
        op: value.op,
        nodeId: entityId(value.nodeId, `${name}.nodeId`),
        inputId: entityId(value.inputId, `${name}.inputId`),
      };
    case "dependency.add":
      exactKeys(
        value,
        ["op", "prerequisiteId", "dependentId", "inputId"],
        [],
        name,
      );
      return {
        op: value.op,
        prerequisiteId: entityId(
          value.prerequisiteId,
          `${name}.prerequisiteId`,
        ),
        dependentId: entityId(value.dependentId, `${name}.dependentId`),
        inputId: entityId(value.inputId, `${name}.inputId`),
      };
    case "dependency.remove":
      exactKeys(
        value,
        ["op", "prerequisiteId", "dependentId", "inputId", "reason"],
        [],
        name,
      );
      return {
        op: value.op,
        prerequisiteId: entityId(
          value.prerequisiteId,
          `${name}.prerequisiteId`,
        ),
        dependentId: entityId(value.dependentId, `${name}.dependentId`),
        inputId: entityId(value.inputId, `${name}.inputId`),
        reason: normalizedText(value.reason, `${name}.reason`, 4000),
      };
    case "doc.add": {
      exactKeys(
        value,
        ["op", "id", "kind", "title"],
        ["body", "path", "sha256", "bytes", "nodeId", "inputId"],
        name,
      );
      const kind = enumValue(value.kind, DOCUMENT_KINDS, `${name}.kind`);
      const result = {
        op: value.op,
        id: documentId(value.id, `${name}.id`),
        kind,
        title: documentTitle(value.title, `${name}.title`),
        nodeId: Object.hasOwn(value, "nodeId")
          ? nullableId(value.nodeId, `${name}.nodeId`)
          : null,
        inputId: Object.hasOwn(value, "inputId")
          ? nullableId(value.inputId, `${name}.inputId`)
          : null,
      };
      if (kind === "file") {
        if (
          Object.hasOwn(value, "body") ||
          !Object.hasOwn(value, "path") ||
          !Object.hasOwn(value, "sha256") ||
          !Object.hasOwn(value, "bytes")
        ) {
          throw invalid(`${name} has invalid file fields`);
        }
        return {
          ...result,
          path: documentPath(value.path, `${name}.path`),
          sha256: sha256(value.sha256, `${name}.sha256`),
          bytes: nonNegativeSafeInteger(value.bytes, `${name}.bytes`),
        };
      }
      if (
        Object.hasOwn(value, "path") ||
        Object.hasOwn(value, "sha256") ||
        Object.hasOwn(value, "bytes")
      ) {
        throw invalid(`${name} has invalid text document fields`);
      }
      const body = Object.hasOwn(value, "body")
        ? documentBody(value.body, `${name}.body`)
        : "";
      return { ...result, body };
    }
    case "doc.update":
      exactKeys(value, ["op", "id", "patch"], [], name);
      return {
        op: value.op,
        id: documentId(value.id, `${name}.id`),
        patch: validateDocumentPatch(value.patch, `${name}.patch`),
      };
    case "doc.remove":
      exactKeys(value, ["op", "id"], [], name);
      return { op: value.op, id: documentId(value.id, `${name}.id`) };
    default:
      throw invalidOp(name);
  }
}

function validateProjectUnchecked(value) {
  plainObject(value, "project");
  exactKeys(value, ["name", "objective"], [], "project");
  return {
    name: normalizedText(value.name, "project.name", 200),
    objective: normalizedText(value.objective, "project.objective", 4000),
  };
}

function validateBatchUnchecked(value) {
  plainObject(value, "batch");
  exactKeys(
    value,
    ["expectedRevision", "actor", "reason", "changes"],
    [],
    "batch",
  );
  const changes = denseDataArray(value.changes, "batch.changes", {
    minimum: 1,
    maximum: 200,
  });
  return {
    expectedRevision: positiveSafeInteger(
      value.expectedRevision,
      "batch.expectedRevision",
    ),
    actor: nonEmptyText(value.actor, "batch.actor"),
    reason: nonEmptyText(value.reason, "batch.reason"),
    changes: changes.map(validateChange),
  };
}

export function validateProject(value) {
  try {
    return validateProjectUnchecked(value);
  } catch (error) {
    if (error?.code === "INVALID_ARGUMENT") throw error;
    throw invalid("project is invalid");
  }
}

export function validateBatch(value) {
  try {
    return validateBatchUnchecked(value);
  } catch (error) {
    if (error?.code === "INVALID_ARGUMENT") throw error;
    throw invalid("batch is invalid");
  }
}
