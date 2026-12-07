import {
  assessEvidenceInventory,
  validateEvidenceInventory,
} from './evidence-inventory.js';

const MAX_DEPTH = 16;
const MAX_NODES = 40_000;
const MAX_STRING_UNITS = 1_000_000;
const MAX_OBJECT_KEYS = 100;
const MAX_KEY_UNITS = 300;
const MAX_ARRAY_LENGTH = 1_000;
const MAX_PATH_UNITS = 300;
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,119}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function invalid() {
  const error = new Error('Invalid handoff declaration argument');
  error.code = 'INVALID_ARGUMENT';
  return error;
}

function fail() {
  throw invalid();
}

function guarded(operation) {
  try {
    return operation();
  } catch (error) {
    if (error && error.code === 'INVALID_ARGUMENT') throw error;
    throw invalid();
  }
}

function defineData(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function snapshotData(root) {
  const holder = {};
  const active = new Set();
  const stack = [{kind: 'visit', value: root, depth: 0, target: holder, key: 'value'}];
  let nodes = 0;
  let stringUnits = 0;

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame.kind === 'exit') {
      active.delete(frame.value);
      continue;
    }

    const {value, depth, target, key} = frame;
    nodes += 1;
    if (nodes > MAX_NODES || depth > MAX_DEPTH) fail();

    if (value === null || typeof value === 'boolean') {
      defineData(target, key, value);
      continue;
    }
    if (typeof value === 'string') {
      stringUnits += value.length;
      if (stringUnits > MAX_STRING_UNITS) fail();
      defineData(target, key, value);
      continue;
    }
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) fail();
      defineData(target, key, value);
      continue;
    }
    if (typeof value !== 'object' || active.has(value)) fail();

    const prototype = Object.getPrototypeOf(value);
    if (Array.isArray(value)) {
      if (prototype !== Array.prototype && prototype !== null) fail();
      if (value.length > MAX_ARRAY_LENGTH) fail();
      const ownKeys = Reflect.ownKeys(value);
      if (ownKeys.some((ownKey) => typeof ownKey === 'symbol')) fail();
      if (ownKeys.length !== value.length + 1 || !ownKeys.includes('length')) fail();
      const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
      if (!lengthDescriptor || !Object.hasOwn(lengthDescriptor, 'value') || lengthDescriptor.enumerable) fail();

      const descriptors = [];
      for (let index = 0; index < value.length; index += 1) {
        const name = String(index);
        if (!ownKeys.includes(name)) fail();
        const descriptor = Object.getOwnPropertyDescriptor(value, name);
        if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) fail();
        descriptors.push(descriptor.value);
      }

      const copy = [];
      defineData(target, key, copy);
      active.add(value);
      stack.push({kind: 'exit', value});
      for (let index = descriptors.length - 1; index >= 0; index -= 1) {
        stack.push({kind: 'visit', value: descriptors[index], depth: depth + 1, target: copy, key: String(index)});
      }
      continue;
    }

    if (prototype !== Object.prototype && prototype !== null) fail();
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.some((ownKey) => typeof ownKey === 'symbol') || ownKeys.length > MAX_OBJECT_KEYS) fail();
    const descriptors = [];
    for (const ownKey of ownKeys) {
      if (ownKey.length > MAX_KEY_UNITS || ownKey.includes('\0')) fail();
      const descriptor = Object.getOwnPropertyDescriptor(value, ownKey);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) fail();
      descriptors.push([ownKey, descriptor.value]);
    }

    const copy = {};
    defineData(target, key, copy);
    active.add(value);
    stack.push({kind: 'exit', value});
    for (let index = descriptors.length - 1; index >= 0; index -= 1) {
      const [name, child] = descriptors[index];
      stack.push({kind: 'visit', value: child, depth: depth + 1, target: copy, key: name});
    }
  }

  return holder.value;
}

function requirePath(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_PATH_UNITS) fail();
  if (value.trim() !== value || /[\u0000-\u001f\u007f\\:]/.test(value)) fail();
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) fail();
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      fail();
    }
  }
  if (value.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) fail();
}

function requireFullMatch(value, pattern) {
  if (typeof value !== 'string') fail();
  const match = pattern.exec(value);
  if (!match || match[0].length !== value.length) fail();
}

function scalar(validate, draft) {
  return {kind: 'scalar', validate, draft};
}

function literal(expected, draft = expected) {
  return scalar((value) => {
    if (value !== expected) fail();
  }, draft);
}

function enumeration(values, draft) {
  const allowed = new Set(values);
  return scalar((value) => {
    if (!allowed.has(value)) fail();
  }, draft);
}

function object(fields, options = {}) {
  return {kind: 'object', fields, ...options};
}

function array(item, options = {}) {
  return {kind: 'array', item, min: 0, max: MAX_ARRAY_LENGTH, ...options};
}

function nullable(inner, draft = null) {
  return {kind: 'nullable', inner, draft};
}

function dynamicObject(keyValidator, valueSchema, options = {}) {
  return {kind: 'dynamicObject', keyValidator, valueSchema, min: 0, max: MAX_OBJECT_KEYS, ...options};
}

const ID = scalar((value) => requireFullMatch(value, ID_PATTERN));
const MODEL_TOKEN = scalar((value) => requireFullMatch(value, MODEL_PATTERN));
const ATTEMPT = scalar((value) => {
  if (!Number.isSafeInteger(value) || value < 1 || Object.is(value, -0)) fail();
});
const COUNT = scalar((value) => {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1000 || Object.is(value, -0)) fail();
});
const POSITIVE_COUNT = scalar((value) => {
  if (!Number.isSafeInteger(value) || value < 1 || value > 1000 || Object.is(value, -0)) fail();
});
const PATH = scalar(requirePath);
const BYTES = scalar((value) => {
  if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) fail();
});
const SHA256 = scalar((value) => {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) fail();
});
const BOOLEAN = scalar((value) => {
  if (typeof value !== 'boolean') fail();
});

const FILE = object({path: PATH, bytes: BYTES, sha256: SHA256});

function uniqueArray(schema, keyOf) {
  schema.unique = keyOf;
  return schema;
}

const IDENTITY = object({
  taskId: ID,
  runId: ID,
  attempt: ATTEMPT,
  role: enumeration(['implementer', 'tester']),
  provider: MODEL_TOKEN,
  model: MODEL_TOKEN,
});

const PATHS_128 = uniqueArray(array(PATH, {max: 128}), (value) => value);
const FILES_128 = uniqueArray(array(FILE, {max: 128}), (value) => value.path);
const IDS = uniqueArray(array(ID, {max: 100}), (value) => value);
const CODE_MAP = dynamicObject(requirePath, SHA256, {max: 32, draft: () => ({})});

const ARTIFACT_FIELDS = {
  designed: nullable(FILE),
  audit: nullable(FILE),
  findings: nullable(FILE),
  review: nullable(FILE),
  commands: nullable(FILE),
  check: nullable(FILE),
  unchangedProof: nullable(FILE),
  manifest: nullable(FILE),
};

const FINDINGS = object({
  open: IDS,
  resolved: IDS,
  processDeviations: IDS,
  blockers: IDS,
});

const CURRENT_EXECUTION = object({
  productCommands: COUNT,
  receipt: FILE,
  results: FILE,
});

const INHERITED = object({
  identity: IDENTITY,
  sourceReady: FILE,
  receipt: FILE,
  results: FILE,
  unchangedProof: FILE,
  codeFiles: CODE_MAP,
  productCommands: POSITIVE_COUNT,
});

const INHERITED_LIST = uniqueArray(array(INHERITED, {max: 16}), (value) => value.identity.runId);
const EXECUTION = object({current: CURRENT_EXECUTION, inherited: INHERITED_LIST});

const BINDING_FIELDS = {
  taskId: ID,
  runId: ID,
  attempt: ATTEMPT,
  role: enumeration(['implementer', 'tester']),
  provider: MODEL_TOKEN,
  model: MODEL_TOKEN,
  controls: object({manifestPath: PATH, readyPath: PATH}, {
    validate(value) {
      if (value.manifestPath === value.readyPath) fail();
    },
  }),
  codePaths: uniqueArray(array(PATH, {min: 1, max: 32}), (value) => value),
  requiredPaths: PATHS_128,
  preserved: FILES_128,
  executionPolicy: enumeration(['current_only', 'inherited_only', 'mixed']),
  minimumCurrentProductCommands: COUNT,
};
const BINDING = object(BINDING_FIELDS);

const READY_FIELDS = {
  contract: literal('pm.handoff-declaration'),
  version: literal(1),
  identity: nullable(IDENTITY),
  completed: scalar((value) => {
    if (typeof value !== 'boolean') fail();
  }, false),
  ready: scalar((value) => {
    if (typeof value !== 'boolean') fail();
  }, false),
  independentReviewCompleted: scalar((value) => {
    if (typeof value !== 'boolean') fail();
  }, false),
  evidenceComplete: scalar((value) => {
    if (typeof value !== 'boolean') fail();
  }, false),
  productAccepted: literal(false),
  verdict: enumeration(['pending', 'pass', 'blocked'], 'pending'),
  blockers: {...IDS, draft: () => []},
  codeFiles: CODE_MAP,
  artifacts: object(ARTIFACT_FIELDS),
  findings: nullable(FINDINGS),
  execution: nullable(EXECUTION),
  failureEvidence: {...FILES_128, draft: () => []},
};
const READY = object(READY_FIELDS);

const INVENTORY = nullable(scalar((value) => {
  validateEvidenceInventory(value);
}));

const HANDOFF = object({binding: BINDING, ready: READY, inventory: INVENTORY});

function validateSchema(value, schema) {
  if (schema.kind === 'nullable') {
    if (value === null) return;
    validateSchema(value, schema.inner);
    return;
  }
  if (schema.kind === 'scalar') {
    schema.validate(value);
    return;
  }
  if (schema.kind === 'array') {
    if (!Array.isArray(value) || value.length < schema.min || value.length > schema.max) fail();
    const seen = schema.unique ? new Set() : null;
    for (const entry of value) {
      validateSchema(entry, schema.item);
      if (seen) {
        const key = schema.unique(entry);
        if (seen.has(key)) fail();
        seen.add(key);
      }
    }
    if (schema.validate) schema.validate(value);
    return;
  }
  if (schema.kind === 'dynamicObject') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) fail();
    const keys = Object.keys(value);
    if (keys.length < schema.min || keys.length > schema.max) fail();
    for (const key of keys) {
      schema.keyValidator(key);
      validateSchema(value[key], schema.valueSchema);
    }
    if (schema.validate) schema.validate(value);
    return;
  }
  if (schema.kind === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) fail();
    const expected = Object.keys(schema.fields);
    const actual = Object.keys(value);
    if (actual.length !== expected.length || expected.some((key) => !Object.hasOwn(value, key))) fail();
    for (const key of expected) validateSchema(value[key], schema.fields[key]);
    if (schema.validate) schema.validate(value);
    return;
  }
  fail();
}

function validatedCopy(value, schema) {
  const copy = snapshotData(value);
  validateSchema(copy, schema);
  if (schema === HANDOFF && copy.inventory !== null) {
    copy.inventory = validateEvidenceInventory(copy.inventory);
  }
  return copy;
}

function draftFromSchema(schema) {
  if (Object.hasOwn(schema, 'draft')) {
    return typeof schema.draft === 'function' ? schema.draft() : schema.draft;
  }
  if (schema.kind === 'object') {
    const result = {};
    for (const [key, child] of Object.entries(schema.fields)) defineData(result, key, draftFromSchema(child));
    return result;
  }
  fail();
}

function fileEqual(left, right) {
  return left.path === right.path && left.bytes === right.bytes && left.sha256 === right.sha256;
}

function stringSetEqual(left, right) {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

function compareStrings(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function assessValidated(handoff) {
  const binding = handoff.binding;
  const ready = handoff.ready;
  const inventory = handoff.inventory;
  const reasons = new Map();
  const add = (code, field, value) => {
    const key = `${code}\0${field}\0${value === null ? '\0' : value}`;
    if (!reasons.has(key)) reasons.set(key, {code, field, value});
  };

  if (ready.identity === null) {
    add('IDENTITY_UNREPORTED', 'ready.identity', null);
  } else {
    for (const key of ['taskId', 'runId', 'attempt', 'role', 'provider', 'model']) {
      if (ready.identity[key] !== binding[key]) add('IDENTITY_MISMATCH', `ready.identity.${key}`, null);
    }
  }
  if (ready.completed !== true) add('COMPLETION_NOT_DECLARED', 'ready.completed', null);
  if (ready.ready !== true) add('READY_NOT_DECLARED', 'ready.ready', null);
  if (ready.evidenceComplete !== true) add('EVIDENCE_NOT_DECLARED', 'ready.evidenceComplete', null);
  if (ready.verdict !== 'pass') add('VERDICT_NOT_PASS', 'ready.verdict', null);
  const expectedIndependent = binding.role === 'tester';
  if (ready.independentReviewCompleted !== expectedIndependent) {
    add('INDEPENDENCE_DECLARATION_MISMATCH', 'ready.independentReviewCompleted', null);
  }

  for (const id of ready.blockers) add('BLOCKING_FINDING', 'ready.blockers', id);
  if (ready.findings === null) {
    add('FINDINGS_UNREPORTED', 'ready.findings', null);
  } else {
    const open = new Set(ready.findings.open);
    const resolved = new Set(ready.findings.resolved);
    const findingBlockers = new Set(ready.findings.blockers);
    const readyBlockers = new Set(ready.blockers);
    for (const id of open) add('OPEN_FINDING', 'ready.findings.open', id);
    for (const id of findingBlockers) add('BLOCKING_FINDING', 'ready.blockers', id);
    for (const id of open) if (resolved.has(id)) add('FINDING_STATE_CONFLICT', 'ready.findings', id);
    for (const id of findingBlockers) {
      if (!open.has(id)) add('FINDING_BLOCKER_NOT_OPEN', 'ready.findings.blockers', id);
    }
    if (!stringSetEqual(readyBlockers, findingBlockers)) {
      add('READY_BLOCKERS_MISMATCH', 'ready.blockers', null);
    }
  }

  const bindingCodePaths = new Set(binding.codePaths);
  const codeEntries = Object.entries(ready.codeFiles);
  const readyCodePaths = new Set(codeEntries.map(([path]) => path));
  for (const path of binding.codePaths) {
    if (!readyCodePaths.has(path)) add('CODE_PATH_MISSING', 'ready.codeFiles', path);
  }
  for (const [path] of codeEntries) {
    if (!bindingCodePaths.has(path)) add('CODE_PATH_UNEXPECTED', 'ready.codeFiles', path);
  }

  const artifactEntries = [];
  for (const slot of Object.keys(ARTIFACT_FIELDS)) {
    const file = ready.artifacts[slot];
    if (file === null) {
      add('ARTIFACT_UNREPORTED', `ready.artifacts.${slot}`, null);
    } else {
      artifactEntries.push({slot, file});
    }
  }
  const manifestArtifact = ready.artifacts.manifest;
  if (manifestArtifact !== null && manifestArtifact.path !== binding.controls.manifestPath) {
    add('MANIFEST_PATH_MISMATCH', 'ready.artifacts.manifest', manifestArtifact.path);
  }
  const artifactPathCounts = new Map();
  for (const {file} of artifactEntries) {
    artifactPathCounts.set(file.path, (artifactPathCounts.get(file.path) ?? 0) + 1);
  }
  for (const [path, count] of artifactPathCounts) {
    if (count >= 2) add('ARTIFACT_ALIAS', 'ready.artifacts', path);
  }

  const references = artifactEntries.map(({slot, file}) => ({file, manifestSlot: slot === 'manifest'}));
  const currentFiles = [];
  const inheritedFiles = [];
  if (ready.execution === null) {
    add('EXECUTION_UNREPORTED', 'ready.execution', null);
  } else {
    const {current, inherited: inheritedEntriesList} = ready.execution;
    currentFiles.push(current.receipt, current.results);
    references.push({file: current.receipt, manifestSlot: false}, {file: current.results, manifestSlot: false});

    if (ready.artifacts.commands !== null && !fileEqual(current.receipt, ready.artifacts.commands)) {
      add('CURRENT_EXECUTION_REFERENCE_MISMATCH', 'ready.execution.current.receipt', null);
    }
    if (ready.artifacts.check !== null && !fileEqual(current.results, ready.artifacts.check)) {
      add('CURRENT_EXECUTION_REFERENCE_MISMATCH', 'ready.execution.current.results', null);
    }

    const policyMismatch =
      (binding.executionPolicy === 'current_only' && inheritedEntriesList.length !== 0) ||
      (binding.executionPolicy === 'inherited_only' && (current.productCommands !== 0 || inheritedEntriesList.length < 1)) ||
      (binding.executionPolicy === 'mixed' && (current.productCommands < 1 || inheritedEntriesList.length < 1));
    if (policyMismatch) add('EXECUTION_POLICY_MISMATCH', 'ready.execution', null);
    if (current.productCommands < binding.minimumCurrentProductCommands) {
      add('CURRENT_COMMAND_MINIMUM_NOT_MET', 'ready.execution.current.productCommands', null);
    }

    for (const inherited of inheritedEntriesList) {
      const runId = inherited.identity.runId;
      if (inherited.identity.taskId !== binding.taskId) {
        add('INHERITED_TASK_MISMATCH', 'ready.execution.inherited.identity.taskId', runId);
      }
      if (runId === binding.runId) {
        add('INHERITED_RUN_REUSED', 'ready.execution.inherited.identity.runId', runId);
      }
      const inheritedEntries = Object.entries(inherited.codeFiles);
      const inheritedKeys = new Set(inheritedEntries.map(([path]) => path));
      let inheritedCodeMismatch = !stringSetEqual(inheritedKeys, bindingCodePaths);
      if (!inheritedCodeMismatch || inheritedEntries.length === codeEntries.length) {
        for (const [path, sha256] of inheritedEntries) {
          if (!Object.hasOwn(ready.codeFiles, path) || ready.codeFiles[path] !== sha256) inheritedCodeMismatch = true;
        }
        if (inheritedEntries.length !== codeEntries.length) inheritedCodeMismatch = true;
      }
      if (inheritedCodeMismatch) {
        add('INHERITED_CODE_MISMATCH', 'ready.execution.inherited.codeFiles', runId);
      }
      const files = [inherited.sourceReady, inherited.receipt, inherited.results, inherited.unchangedProof];
      const paths = new Set(files.map((file) => file.path));
      if (paths.size !== files.length) add('INHERITED_REFERENCE_ALIAS', 'ready.execution.inherited', runId);
      inheritedFiles.push(...files);
      for (const file of files) references.push({file, manifestSlot: false});
    }
  }
  for (const file of ready.failureEvidence) references.push({file, manifestSlot: false});

  const controls = new Set([binding.controls.manifestPath, binding.controls.readyPath]);
  for (const {file, manifestSlot} of references) {
    if (!manifestSlot && controls.has(file.path)) add('REFERENCE_USES_CONTROL', 'ready.references', file.path);
  }

  const required = new Set([...binding.codePaths, ...binding.requiredPaths]);
  for (const {file, manifestSlot} of references) if (!manifestSlot) required.add(file.path);
  for (const path of required) {
    if (controls.has(path)) add('TASK_PATH_IS_CONTROL', 'binding.requiredPaths', path);
  }

  let inventoryAssessment = null;
  if (inventory === null) {
    add('INVENTORY_UNREPORTED', 'inventory', null);
  } else {
    inventoryAssessment = assessEvidenceInventory(inventory);
    if (inventoryAssessment.status === 'blocked') add('INVENTORY_BLOCKED', 'inventory', null);
    for (const key of ['manifestPath', 'readyPath']) {
      if (inventory.controls[key] !== binding.controls[key]) {
        add('CONTROL_PATH_MISMATCH', `inventory.controls.${key}`, null);
      }
    }

    const observed = new Map(inventory.inventory.map((file) => [file.path, file]));
    const manifest = new Map(inventory.manifest.entries.map((file) => [file.path, file]));
    const owned = new Set(inventory.ownedPaths);
    const declaredRequired = new Set(inventory.requiredPaths);
    const preserved = new Map(inventory.preserved.map((file) => [file.path, file]));

    for (const [path, sha256] of codeEntries) {
      const file = observed.get(path);
      if (file && file.sha256 !== sha256) add('CODE_HASH_MISMATCH', 'ready.codeFiles', path);
    }
    for (const path of required) {
      if (!declaredRequired.has(path)) add('REQUIRED_PATH_UNDECLARED', 'inventory.requiredPaths', path);
      if (!observed.has(path)) add('TASK_FILE_UNOBSERVED', 'inventory.inventory', path);
      if (!manifest.has(path)) add('TASK_ENTRY_MISSING', 'inventory.manifest.entries', path);
    }
    for (const {file} of references) {
      const observedFile = observed.get(file.path);
      if (!observedFile) {
        add('REFERENCE_UNOBSERVED', 'ready.references', file.path);
      } else if (!fileEqual(file, observedFile)) {
        add('REFERENCE_METADATA_MISMATCH', 'ready.references', file.path);
      }
    }

    const currentOwned = new Set();
    for (const {slot, file} of artifactEntries) if (slot !== 'manifest') currentOwned.add(file.path);
    for (const file of currentFiles) currentOwned.add(file.path);
    for (const path of currentOwned) {
      if (!owned.has(path)) add('CURRENT_FILE_NOT_OWNED', 'inventory.ownedPaths', path);
    }

    const historical = [...binding.preserved, ...inheritedFiles];
    for (const file of ready.failureEvidence) if (!owned.has(file.path)) historical.push(file);
    for (const expected of historical) {
      const declared = preserved.get(expected.path);
      if (!declared) {
        add('PRESERVATION_UNDECLARED', 'inventory.preserved', expected.path);
      } else if (!fileEqual(expected, declared)) {
        add('PRESERVATION_BINDING_MISMATCH', 'inventory.preserved', expected.path);
      }
    }
  }

  const sortedReasons = [...reasons.values()].sort((left, right) => {
    let result = compareStrings(left.code, right.code);
    if (result !== 0) return result;
    result = compareStrings(left.field, right.field);
    if (result !== 0) return result;
    if (left.value === null) return right.value === null ? 0 : -1;
    if (right.value === null) return 1;
    return compareStrings(left.value, right.value);
  });

  return {
    status: sortedReasons.length === 0 && inventoryAssessment?.status === 'consistent_by_declaration'
      ? 'consistent_by_declaration'
      : 'blocked',
    reasons: sortedReasons,
    inventoryAssessment,
    checked: {
      codeFiles: codeEntries.length,
      requiredPaths: required.size,
      currentProductCommands: ready.execution === null ? null : ready.execution.current.productCommands,
      inheritedProductCommands: ready.execution === null
        ? null
        : ready.execution.inherited
          .map((entry) => ({runId: entry.identity.runId, productCommands: entry.productCommands}))
          .sort((left, right) => compareStrings(left.runId, right.runId)),
    },
    filesRead: false,
    contentVerified: false,
    identityAuthenticated: false,
    lifecycleVerified: false,
    independenceVerified: false,
    hostActionExecuted: false,
    productAccepted: false,
    effects: [],
  };
}

export function createHandoffDraft(binding) {
  return guarded(() => ({
    binding: validatedCopy(binding, BINDING),
    ready: draftFromSchema(READY),
    inventory: null,
  }));
}

export function validateHandoffDeclaration(value) {
  return guarded(() => validatedCopy(value, HANDOFF));
}

export function assessHandoffDeclaration(value) {
  return guarded(() => assessValidated(validatedCopy(value, HANDOFF)));
}
