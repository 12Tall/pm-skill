import { createHash } from "node:crypto";

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/u;
const OWNER = /^[A-Za-z0-9-]{1,39}$/u;
const REPOSITORY = /^[A-Za-z0-9._-]{1,100}$/u;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._:-]{0,49}$/u;
const MAX_ISSUES = 200;
const MAX_CHANGES = 200;
// Plan-DB validation measures these limits in UTF-16 code units (String#length).
const MAX_INPUT_UNITS = 100000;
const MAX_SOURCE_UNITS = 1000;
const MAX_TITLE_UNITS = 300;
const MAX_CREATED_AT_UNITS = 100;

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function codePoints(value) {
  return Array.from(value).length;
}

function truncateUnits(value, limit) {
  let result = "";
  for (const point of value) {
    if (result.length + point.length > limit) break;
    result += point;
  }
  return result;
}

function normalizeRepo(value) {
  if (typeof value !== "string") throw invalid("repo is invalid");
  const parts = value.split("/");
  if (
    parts.length !== 2 ||
    !OWNER.test(parts[0]) ||
    !REPOSITORY.test(parts[1]) ||
    parts[1] === "." ||
    parts[1] === ".."
  ) {
    throw invalid("repo is invalid");
  }
  return value;
}

function normalizeAllow(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) {
    throw invalid("allow must contain 1 to 50 logins");
  }
  const result = [];
  const seen = new Set();
  for (const login of value) {
    if (typeof login !== "string" || !LOGIN.test(login)) {
      throw invalid("allow contains an invalid login");
    }
    const key = login.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(login);
    }
  }
  return { values: result, keys: seen };
}

export function validateIssueIntakeConfig(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw invalid("git.issueIntake must be an object");
  }
  const required = ["repo", "allow", "label", "schedule"];
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== required.length ||
    keys.some((key) => typeof key !== "string" || !required.includes(key)) ||
    required.some((key) => !Object.hasOwn(value, key))
  ) {
    throw invalid(`git.issueIntake requires keys: ${required.join(", ")}`);
  }
  const repo = normalizeRepo(value.repo);
  const allow = normalizeAllow(value.allow).values;
  if (typeof value.label !== "string" || !LABEL.test(value.label)) {
    throw invalid("label is invalid");
  }
  if (value.schedule !== "daily" && value.schedule !== "manual") {
    throw invalid("schedule is invalid; allowed: daily, manual");
  }
  return { repo, allow, label: value.label, schedule: value.schedule };
}

function validateUrl(value, repo, number) {
  if (typeof value !== "string") throw invalid("issue url is invalid");
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/([0-9]+)$/u.exec(value);
  if (
    match === null ||
    `${match[1]}/${match[2]}`.toLowerCase() !== repo.toLowerCase() ||
    Number(match[3]) !== number ||
    String(number) !== match[3]
  ) {
    throw invalid("issue url is invalid");
  }
}

function validateIssues(value, repo) {
  if (!Array.isArray(value) || value.length > MAX_ISSUES) {
    throw invalid("issues must be an array of at most 200 items");
  }
  const numbers = new Set();
  return Array.from(value, (issue) => {
    if (issue === null || typeof issue !== "object" || Array.isArray(issue)) {
      throw invalid("issue is invalid");
    }
    if (!Number.isSafeInteger(issue.number) || issue.number < 1) {
      throw invalid("issue number is invalid");
    }
    if (numbers.has(issue.number)) throw invalid("issue numbers must be unique");
    numbers.add(issue.number);
    if (
      typeof issue.title !== "string" ||
      codePoints(issue.title.trim()) < 1 ||
      codePoints(issue.title.trim()) > 256
    ) {
      throw invalid("issue title is invalid");
    }
    if (typeof issue.body !== "string") throw invalid("issue body is invalid");
    if (
      issue.author === null ||
      typeof issue.author !== "object" ||
      Array.isArray(issue.author) ||
      typeof issue.author.login !== "string" ||
      !LOGIN.test(issue.author.login)
    ) {
      throw invalid("issue author is invalid");
    }
    if (!Array.isArray(issue.labels)) throw invalid("issue labels are invalid");
    const labels = Array.from(issue.labels, (label) => {
      if (
        label === null ||
        typeof label !== "object" ||
        Array.isArray(label) ||
        typeof label.name !== "string"
      ) {
        throw invalid("issue label is invalid");
      }
      return label.name;
    });
    validateUrl(issue.url, repo, issue.number);
    if (
      typeof issue.createdAt !== "string" ||
      issue.createdAt.length > MAX_CREATED_AT_UNITS
    ) {
      throw invalid("issue createdAt is invalid");
    }
    return {
      number: issue.number,
      title: issue.title,
      body: issue.body,
      author: issue.author.login,
      labels,
      url: issue.url,
      createdAt: issue.createdAt,
    };
  }).sort((left, right) => left.number - right.number);
}

function mappedLabel(labels) {
  const names = new Set(labels.map((name) => name.toLowerCase()));
  if (names.has("bug")) return "bug";
  if (names.has("enhancement") || names.has("feature")) return "feature";
  if (names.has("documentation") || names.has("docs")) return "docs";
  if (names.has("question")) return "question";
  return "other";
}

function exists(read) {
  try {
    read();
    return true;
  } catch (error) {
    if (error?.code === "NOT_FOUND") return false;
    throw error;
  }
}

export function planIssueIntake({
  issues,
  repo,
  allow,
  label = "todo",
  parentId = null,
  store,
} = {}) {
  const normalizedRepo = normalizeRepo(repo);
  const allowed = normalizeAllow(allow);
  if (typeof label !== "string" || !LABEL.test(label)) {
    throw invalid("label is invalid");
  }
  if (parentId !== null) store.tree({ rootId: parentId });

  const normalizedIssues = validateIssues(issues, normalizedRepo);
  const revision = store.info().revision;
  const hash = createHash("sha256")
    .update(normalizedRepo.toLowerCase())
    .digest("hex")
    .slice(0, 8);
  const rootId = `GH-ISSUES-${hash}`;
  const rootExists = exists(() => store.tree({ rootId }));
  const planned = [];
  const issueChanges = [];
  const labelCommands = [];
  let changesCount = 0;
  let rootPlanned = false;
  let deferred = false;

  for (const issue of normalizedIssues) {
    const trusted = allowed.keys.has(issue.author.toLowerCase());
    const inputId = `${trusted ? "U" : "O"}-GH-ISSUE-${issue.number}-${hash}`;
    const nodeId = trusted ? `GH-ISSUE-${issue.number}-${hash}` : null;
    const result = {
      number: issue.number,
      url: issue.url,
      author: issue.author,
      trusted,
      status: "untrusted",
      inputId,
      nodeId,
    };

    if (deferred) {
      result.status = "deferred";
      if (!trusted) result.nodeId = null;
      planned.push(result);
      continue;
    }

    if (exists(() => store.input(inputId))) {
      result.status = "stored";
    } else {
      const text = `#${issue.number} ${issue.title}\n\n${issue.body}`;
      if (text.length > MAX_INPUT_UNITS) {
        result.status = "too_large";
        result.nodeId = null;
      } else {
        const source = `GitHub issue ${issue.url} by @${issue.author} at ${issue.createdAt}`;
        if (source.length > MAX_SOURCE_UNITS) {
          throw invalid("issue source exceeds 1000 characters");
        }
        const category = mappedLabel(issue.labels);
        const changes = trusted
          ? [
              { op: "input.add", id: inputId, kind: "user", text, source },
              { op: "label.set", inputId, label: category, by: "agent" },
              {
                op: "node.add",
                id: nodeId,
                parentId: rootId,
                title: truncateUnits(`Issue #${issue.number}: ${issue.title}`, MAX_TITLE_UNITS),
                category,
                state: "planned",
                inputId,
                acceptance: `修复Issue #${issue.number}所述问题；有复现或测试证据；推送后在Issue评论提交并关闭`,
              },
            ]
          : [{ op: "input.add", id: inputId, kind: "observation", text, source }];
        const rootCost = trusted && !rootExists && !rootPlanned ? 1 : 0;
        if (changesCount + rootCost + changes.length > MAX_CHANGES) {
          deferred = true;
          result.status = "deferred";
          if (!trusted) result.nodeId = null;
          planned.push(result);
          continue;
        }
        if (rootCost === 1) rootPlanned = true;
        changesCount += rootCost + changes.length;
        issueChanges.push(...changes);
        result.status = trusted ? "new" : "untrusted";
      }
    }

    const hasTargetLabel = issue.labels.some(
      (name) => name.toLowerCase() === label.toLowerCase(),
    );
    if (
      trusted &&
      (result.status === "new" || result.status === "stored") &&
      !hasTargetLabel
    ) {
      labelCommands.push([
        "gh",
        "issue",
        "edit",
        String(issue.number),
        "-R",
        normalizedRepo,
        "--add-label",
        label,
      ]);
    }
    planned.push(result);
  }

  const changes = [];
  if (rootPlanned) {
    const root = {
      op: "node.add",
      id: rootId,
      title: `GitHub Issue：${normalizedRepo}`,
      category: "issues",
      state: "planned",
    };
    if (parentId !== null) root.parentId = parentId;
    changes.push(root);
  }
  changes.push(...issueChanges);

  return {
    repo: normalizedRepo,
    revision,
    rootId,
    issues: planned,
    batch: changes.length === 0
      ? null
      : {
          expectedRevision: revision,
          actor: "issue-intake",
          reason: `收件GitHub Issue：${normalizedRepo}`,
          changes,
        },
    labelCommands,
  };
}
