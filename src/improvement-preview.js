const INVALID_ARGUMENT = 'INVALID_ARGUMENT';
const NOT_ACCEPTED = 'NOT_ACCEPTED';
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const SHA1_PATTERN = /^[0-9a-f]{40}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const TEXT_FORBIDDEN_PATTERN = /[\u0000-\u001f\u007f\u2028\u2029]/u;
const PATH_CONTROL_PATTERN = /[\p{Cc}\u2028\u2029]/u;
const MARKDOWN_PATTERN = /[\\`*_{}\[\]()#+.!|>~-]/g;

function failure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message = 'The improvement preview input is invalid.') {
  throw failure(INVALID_ARGUMENT, message);
}

function inspectRecord(value, expectedKeys, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid(`${label} must be an object.`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    invalid(`${label} must be an ordinary object.`);
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== expectedKeys.length || keys.some((key) => typeof key !== 'string')) {
    invalid(`${label} has an invalid structure.`);
  }
  const expected = new Set(expectedKeys);
  for (const key of keys) {
    if (!expected.has(key)) invalid(`${label} has an invalid structure.`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      invalid(`${label} must contain enumerable data properties only.`);
    }
  }
}

function inspectArray(value, minimum, maximum, label) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    invalid(`${label} must be a standard array.`);
  }
  if (value.length < minimum || value.length > maximum) {
    invalid(`${label} has an invalid length.`);
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1 || !keys.includes('length')) {
    invalid(`${label} must be dense and have no extra properties.`);
  }
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
  if (!lengthDescriptor || lengthDescriptor.enumerable || !Object.hasOwn(lengthDescriptor, 'value')) {
    invalid(`${label} has an invalid length property.`);
  }
  for (let index = 0; index < value.length; index += 1) {
    const key = String(index);
    if (!Object.hasOwn(value, key)) invalid(`${label} must be dense.`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      invalid(`${label} must contain enumerable data elements only.`);
    }
  }
}

function hasUnpairedSurrogate(value) {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeStringValidator() {
  let total = 0;
  function count(value, label) {
    if (typeof value !== 'string') invalid(`${label} must be a string.`);
    total += value.length;
    if (total > 60000) invalid('The total string length exceeds 60000 UTF-16 code units.');
    if (hasUnpairedSurrogate(value)) invalid(`${label} contains an unpaired surrogate.`);
    return value;
  }
  return { count };
}

function validateText(strings, value, minimum, maximum, label) {
  strings.count(value, label);
  if (value.length < minimum || value.length > maximum) invalid(`${label} has an invalid length.`);
  if (value.trim() !== value || TEXT_FORBIDDEN_PATTERN.test(value)) {
    invalid(`${label} must be trimmed single-line text without control characters.`);
  }
  return value;
}

function validateId(strings, value, label) {
  strings.count(value, label);
  if (!ID_PATTERN.test(value)) invalid(`${label} is not a valid ID.`);
  return value;
}

function validateEnum(strings, value, allowed, label) {
  strings.count(value, label);
  if (!allowed.includes(value)) invalid(`${label} has an unsupported value.`);
  return value;
}

function validateSha(strings, value, pattern, label) {
  strings.count(value, label);
  if (!pattern.test(value)) invalid(`${label} is not a valid lowercase digest.`);
  return value;
}

function validateReference(strings, value, kind, label) {
  strings.count(value, label);
  const maximum = kind === 'public' ? 300 : 60000;
  if (value.length < 1 || value.length > maximum || value.trim() !== value) {
    invalid(`${label} has an invalid length or surrounding whitespace.`);
  }
  if (PATH_CONTROL_PATTERN.test(value) || value.startsWith('/') || value.includes('\\') ||
      value.includes(':') || value.includes('%') || value.includes('?') || value.includes('#')) {
    invalid(`${label} is not a safe relative reference.`);
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..' || segment.startsWith('.'))) {
    invalid(`${label} is not a canonical relative reference.`);
  }
  if (kind === 'public') {
    const rootFile = value === 'README.md' || value === 'SKILL.md';
    const docsFile = segments.length >= 2 && segments[0] === 'docs' && segments.at(-1).endsWith('.md');
    const testFile = segments.length >= 2 && segments[0] === 'test' && segments.at(-1).endsWith('.js');
    if (!rootFile && !docsFile && !testFile) invalid(`${label} is not an allowed public reference.`);
  } else {
    const extension = segments.at(-1);
    const allowedExtension = extension.endsWith('.png') || extension.endsWith('.jpg') ||
      extension.endsWith('.jpeg') || extension.endsWith('.webp');
    if (segments.length < 3 || segments[0] !== 'docs' || segments[1] !== 'images' || !allowedExtension) {
      invalid(`${label} is not an allowed image reference.`);
    }
  }
  return value;
}

function validateEvidence(strings, value, label) {
  inspectArray(value, 1, 8, label);
  const seen = new Set();
  const result = [];
  for (let index = 0; index < value.length; index += 1) {
    const reference = validateReference(strings, value[index], 'public', `${label}[${index}]`);
    if (seen.has(reference)) invalid(`${label} must not contain duplicates.`);
    seen.add(reference);
    result.push(reference);
  }
  result.sort();
  return result;
}

function validateLimitations(strings, value, label) {
  inspectArray(value, 0, 8, label);
  const result = [];
  for (let index = 0; index < value.length; index += 1) {
    result.push(validateText(strings, value[index], 1, 500, `${label}[${index}]`));
  }
  return result;
}

function validateImage(strings, value, label) {
  inspectRecord(value, ['path', 'commit', 'sha256', 'context'], label);
  return {
    path: validateReference(strings, value.path, 'image', `${label}.path`),
    commit: validateSha(strings, value.commit, SHA1_PATTERN, `${label}.commit`),
    sha256: validateSha(strings, value.sha256, SHA256_PATTERN, `${label}.sha256`),
    context: validateText(strings, value.context, 1, 1000, `${label}.context`),
  };
}

function validateInput(value) {
  const strings = makeStringValidator();
  inspectRecord(value, [
    'schemaVersion', 'taskId', 'title', 'synthetic', 'changeType', 'baseCommit', 'headCommit',
    'baselineReason', 'acceptance', 'items', 'screenshots',
  ], 'input');

  if (value.schemaVersion !== 1) invalid('schemaVersion must be 1.');
  if (typeof value.synthetic !== 'boolean') invalid('synthetic must be a boolean.');

  const taskId = validateId(strings, value.taskId, 'taskId');
  const title = validateText(strings, value.title, 1, 200, 'title');
  const changeType = validateEnum(strings, value.changeType, ['functional', 'documentation'], 'changeType');
  const baseCommit = value.baseCommit === null
    ? null
    : validateSha(strings, value.baseCommit, SHA1_PATTERN, 'baseCommit');
  const headCommit = validateSha(strings, value.headCommit, SHA1_PATTERN, 'headCommit');
  const baselineReason = value.baselineReason === null
    ? null
    : validateText(strings, value.baselineReason, 1, 1000, 'baselineReason');

  inspectRecord(value.acceptance, ['status', 'evidence'], 'acceptance');
  const acceptance = {
    status: validateEnum(strings, value.acceptance.status, ['accepted', 'pending', 'rejected'], 'acceptance.status'),
    evidence: validateEvidence(strings, value.acceptance.evidence, 'acceptance.evidence'),
  };

  inspectArray(value.items, 1, 50, 'items');
  const itemIds = new Set();
  const items = [];
  for (let index = 0; index < value.items.length; index += 1) {
    const item = value.items[index];
    const label = `items[${index}]`;
    inspectRecord(item, ['id', 'point', 'before', 'after', 'evidence', 'limitations'], label);
    const id = validateId(strings, item.id, `${label}.id`);
    if (itemIds.has(id)) invalid('Item IDs must be unique.');
    itemIds.add(id);
    items.push({
      id,
      point: validateText(strings, item.point, 1, 200, `${label}.point`),
      before: item.before === null ? null : validateText(strings, item.before, 1, 2000, `${label}.before`),
      after: validateText(strings, item.after, 1, 2000, `${label}.after`),
      evidence: validateEvidence(strings, item.evidence, `${label}.evidence`),
      limitations: validateLimitations(strings, item.limitations, `${label}.limitations`),
    });
  }

  inspectRecord(value.screenshots, ['status', 'reason', 'pairs'], 'screenshots');
  const screenshotStatus = validateEnum(
    strings,
    value.screenshots.status,
    ['not_applicable', 'missing', 'provided'],
    'screenshots.status',
  );
  const screenshotReason = value.screenshots.reason === null
    ? null
    : validateText(strings, value.screenshots.reason, 1, 1000, 'screenshots.reason');
  inspectArray(value.screenshots.pairs, 0, 8, 'screenshots.pairs');
  const pairIds = new Set();
  const imagePaths = new Set();
  const pairs = [];
  for (let index = 0; index < value.screenshots.pairs.length; index += 1) {
    const pair = value.screenshots.pairs[index];
    const label = `screenshots.pairs[${index}]`;
    inspectRecord(pair, ['id', 'caption', 'before', 'after'], label);
    const id = validateId(strings, pair.id, `${label}.id`);
    if (pairIds.has(id)) invalid('Screenshot pair IDs must be unique.');
    pairIds.add(id);
    const before = validateImage(strings, pair.before, `${label}.before`);
    const after = validateImage(strings, pair.after, `${label}.after`);
    if (imagePaths.has(before.path) || imagePaths.has(after.path) || before.path === after.path) {
      invalid('Screenshot image paths must be unique.');
    }
    imagePaths.add(before.path);
    imagePaths.add(after.path);
    pairs.push({
      id,
      caption: validateText(strings, pair.caption, 1, 500, `${label}.caption`),
      before,
      after,
    });
  }

  if (baseCommit === null) {
    if (baselineReason === null || items.some((item) => item.before !== null)) {
      invalid('A missing base requires a reason and null item before values.');
    }
  } else {
    if (baseCommit === headCommit || baselineReason !== null || items.some((item) => item.before === null)) {
      invalid('A present base requires a distinct head, no baseline reason, and item before text.');
    }
  }

  if (screenshotStatus === 'provided') {
    if (screenshotReason !== null || pairs.length === 0 || baseCommit === null) {
      invalid('Provided screenshots require a base, pairs, and a null reason.');
    }
    for (const pair of pairs) {
      if (pair.before.commit !== baseCommit || pair.after.commit !== headCommit) {
        invalid('Screenshot commits do not match the preview commits.');
      }
    }
  } else if (screenshotReason === null || pairs.length !== 0) {
    invalid('Non-provided screenshots require a reason and no pairs.');
  }

  items.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  pairs.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

  return {
    schemaVersion: 1,
    taskId,
    title,
    synthetic: value.synthetic,
    changeType,
    baseCommit,
    headCommit,
    baselineReason,
    acceptance,
    items,
    screenshots: {
      status: screenshotStatus,
      reason: screenshotReason,
      pairs,
    },
  };
}

function escapeMarkdown(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(MARKDOWN_PATTERN, '\\$&');
}

function encodePath(reference) {
  return reference.split('/').map((segment) => encodeURIComponent(segment)
    .replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');
}

function renderReference(reference) {
  return `[${escapeMarkdown(reference)}](${encodePath(reference)})`;
}

function renderMarkdown(input) {
  const lines = [
    `# Improvement preview: ${escapeMarkdown(input.title)}`,
    '',
    `- **Task:** ${escapeMarkdown(input.taskId)}`,
    `- **Change type:** ${escapeMarkdown(input.changeType)}`,
    `- **Head commit:** \`${input.headCommit}\``,
  ];
  if (input.synthetic) {
    lines.splice(2, 0, '> **SYNTHETIC TEST ONLY — fictional data, not a production result.**', '');
  }
  if (input.baseCommit === null) {
    lines.push('- **Base commit:** unavailable');
    lines.push(`- **Baseline reason:** ${escapeMarkdown(input.baselineReason)}`);
  } else {
    lines.push(`- **Base commit:** \`${input.baseCommit}\``);
  }
  lines.push(
    '- **Acceptance:** declared as accepted by the input; declaration only, not independently verified.',
    `- **Acceptance evidence (not read):** ${input.acceptance.evidence.map(renderReference).join(', ')}`,
    '- **Verification limits:** commits were not checked, evidence was not read, and screenshots were not read or validated.',
    '',
    '## Improvement items',
    '',
  );

  for (const item of input.items) {
    lines.push(`### ${escapeMarkdown(item.id)} — ${escapeMarkdown(item.point)}`);
    lines.push(`- **Improvement point:** ${escapeMarkdown(item.point)}`);
    lines.push(`- **Before:** ${item.before === null ? 'Unavailable because no base was supplied.' : escapeMarkdown(item.before)}`);
    lines.push(`- **After:** ${escapeMarkdown(item.after)}`);
    lines.push(`- **Evidence (not read):** ${item.evidence.map(renderReference).join(', ')}`);
    lines.push(`- **Limitations:** ${item.limitations.length === 0 ? 'None declared.' : item.limitations.map(escapeMarkdown).join('; ')}`);
    lines.push('');
  }

  lines.push('## Screenshots', '');
  lines.push(`- **Status:** ${escapeMarkdown(input.screenshots.status)}`);
  if (input.screenshots.status !== 'provided') {
    lines.push(`- **Reason:** ${escapeMarkdown(input.screenshots.reason)}`);
  } else {
    lines.push('- Screenshot files, contents, existence, and authenticity were not checked.');
    lines.push('');
    for (const pair of input.screenshots.pairs) {
      lines.push(`### ${escapeMarkdown(pair.id)} — ${escapeMarkdown(pair.caption)}`);
      lines.push(`- **Before reference:** ${renderReference(pair.before.path)}`);
      lines.push(`  - Commit: \`${pair.before.commit}\``);
      lines.push(`  - SHA-256: \`${pair.before.sha256}\``);
      lines.push(`  - Context: ${escapeMarkdown(pair.before.context)}`);
      lines.push(`- **After reference:** ${renderReference(pair.after.path)}`);
      lines.push(`  - Commit: \`${pair.after.commit}\``);
      lines.push(`  - SHA-256: \`${pair.after.sha256}\``);
      lines.push(`  - Context: ${escapeMarkdown(pair.after.context)}`);
      lines.push('');
    }
  }

  lines.push(
    '',
    '## Publication',
    '',
    '- **Status:** not_run',
    '- **Reason:** offline_preview_only',
    '- This preview was not packaged, uploaded, or published.',
    '',
  );
  return lines.join('\n');
}

export function createImprovementPreview(value) {
  try {
    const input = validateInput(value);
    if (input.acceptance.status !== 'accepted') {
      throw failure(NOT_ACCEPTED, 'The improvement has not been declared accepted.');
    }
    return {
      contract: 'pm.improvement-preview',
      version: 1,
      input,
      verification: {
        acceptance: 'declared_only',
        commits: 'not_checked',
        evidence: 'not_read',
        screenshots: 'not_read',
      },
      publication: {
        status: 'not_run',
        reason: 'offline_preview_only',
      },
      markdown: renderMarkdown(input),
    };
  } catch (error) {
    if (error && (error.code === INVALID_ARGUMENT || error.code === NOT_ACCEPTED)) throw error;
    throw failure(INVALID_ARGUMENT, 'The improvement preview input is invalid.');
  }
}
