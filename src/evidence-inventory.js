const MAX_DEPTH = 8;
const MAX_NODES = 20_000;
const MAX_STRING_UNITS = 1_000_000;
const MAX_OBJECT_KEYS = 100;
const MAX_KEY_UNITS = 300;
const MAX_ARRAY_LENGTH = 1_000;
const MAX_PATH_UNITS = 300;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function invalid() {
  const error = new Error('Invalid evidence inventory argument');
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
    if (error && error.code === 'INVALID_ARGUMENT') {
      throw error;
    }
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

    if (typeof value !== 'object') fail();
    if (active.has(value)) fail();

    const prototype = Object.getPrototypeOf(value);
    const isArray = Array.isArray(value);
    if (isArray) {
      if (prototype !== Array.prototype && prototype !== null) fail();
      if (value.length > MAX_ARRAY_LENGTH) fail();

      const ownKeys = Reflect.ownKeys(value);
      if (ownKeys.some((ownKey) => typeof ownKey === 'symbol')) fail();
      if (ownKeys.length !== value.length + 1 || !ownKeys.includes('length')) fail();

      const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
      if (!lengthDescriptor || !Object.hasOwn(lengthDescriptor, 'value') || lengthDescriptor.enumerable) fail();

      for (let index = 0; index < value.length; index += 1) {
        const name = String(index);
        if (!ownKeys.includes(name)) fail();
        const descriptor = Object.getOwnPropertyDescriptor(value, name);
        if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) fail();
      }

      const copy = [];
      defineData(target, key, copy);
      active.add(value);
      stack.push({kind: 'exit', value});
      for (let index = value.length - 1; index >= 0; index -= 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        stack.push({kind: 'visit', value: descriptor.value, depth: depth + 1, target: copy, key: String(index)});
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

function requireClosedObject(value, keys) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail();
  const actual = Object.keys(value);
  if (actual.length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) fail();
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

  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) fail();
}

function requireBytes(value) {
  if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) fail();
}

function requireSha256(value) {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) fail();
}

function validateFile(value) {
  requireClosedObject(value, ['path', 'bytes', 'sha256']);
  requirePath(value.path);
  requireBytes(value.bytes);
  requireSha256(value.sha256);
}

function validateFiles(value) {
  if (!Array.isArray(value)) fail();
  const seen = new Set();
  for (const file of value) {
    validateFile(file);
    if (seen.has(file.path)) fail();
    seen.add(file.path);
  }
}

function validatePaths(value) {
  if (!Array.isArray(value)) fail();
  const seen = new Set();
  for (const path of value) {
    requirePath(path);
    if (seen.has(path)) fail();
    seen.add(path);
  }
}

function validateSnapshot(value) {
  requireClosedObject(value, [
    'contract',
    'version',
    'controls',
    'inventory',
    'manifest',
    'ownedPaths',
    'requiredPaths',
    'preserved',
  ]);
  if (value.contract !== 'pm.evidence-inventory' || value.version !== 1) fail();

  requireClosedObject(value.controls, ['manifestPath', 'readyPath']);
  requirePath(value.controls.manifestPath);
  requirePath(value.controls.readyPath);
  if (value.controls.manifestPath === value.controls.readyPath) fail();

  validateFiles(value.inventory);
  requireClosedObject(value.manifest, ['entries', 'exclusions']);
  validateFiles(value.manifest.entries);
  validatePaths(value.manifest.exclusions);
  validatePaths(value.ownedPaths);
  validatePaths(value.requiredPaths);
  validateFiles(value.preserved);
  return value;
}

function validatedCopy(value) {
  return validateSnapshot(snapshotData(value));
}

function addReason(reasons, code, path) {
  reasons.set(`${code}\0${path}`, {code, path});
}

export function validateEvidenceInventory(value) {
  return guarded(() => validatedCopy(value));
}

export function assessEvidenceInventory(value) {
  return guarded(() => {
    const copy = validatedCopy(value);
    const inventory = new Map(copy.inventory.map((file) => [file.path, file]));
    const manifest = new Map(copy.manifest.entries.map((file) => [file.path, file]));
    const owned = new Set(copy.ownedPaths);
    const required = new Set(copy.requiredPaths);
    const exclusions = new Set(copy.manifest.exclusions);
    const allowedExclusions = new Set([copy.controls.manifestPath, copy.controls.readyPath]);
    const reasons = new Map();

    for (const path of allowedExclusions) {
      if (!inventory.has(path)) addReason(reasons, 'CONTROL_FILE_UNOBSERVED', path);
      if (!owned.has(path)) addReason(reasons, 'CONTROL_PATH_NOT_OWNED', path);
      if (!exclusions.has(path)) addReason(reasons, 'EXCLUSION_MISSING', path);
    }

    for (const path of exclusions) {
      if (!allowedExclusions.has(path)) addReason(reasons, 'EXCLUSION_NOT_ALLOWED', path);
      if (manifest.has(path)) addReason(reasons, 'EXCLUDED_ENTRY_PRESENT', path);
    }

    for (const path of owned) {
      if (!inventory.has(path)) addReason(reasons, 'OWN_FILE_UNOBSERVED', path);
      if (!allowedExclusions.has(path) && !manifest.has(path)) addReason(reasons, 'OWN_FILE_OMITTED', path);
    }

    for (const path of required) {
      if (!inventory.has(path)) addReason(reasons, 'REQUIRED_FILE_UNOBSERVED', path);
      if (!manifest.has(path)) addReason(reasons, 'REQUIRED_ENTRY_MISSING', path);
      if (exclusions.has(path)) addReason(reasons, 'REQUIRED_PATH_EXCLUDED', path);
    }

    for (const [path, entry] of manifest) {
      const observed = inventory.get(path);
      if (!observed) {
        addReason(reasons, 'MANIFEST_ENTRY_UNOBSERVED', path);
      } else if (entry.bytes !== observed.bytes || entry.sha256 !== observed.sha256) {
        addReason(reasons, 'MANIFEST_METADATA_MISMATCH', path);
      }
    }

    for (const preserved of copy.preserved) {
      const observed = inventory.get(preserved.path);
      if (!observed) {
        addReason(reasons, 'PRESERVED_FILE_UNOBSERVED', preserved.path);
      } else if (preserved.bytes !== observed.bytes || preserved.sha256 !== observed.sha256) {
        addReason(reasons, 'PRESERVED_FILE_CHANGED', preserved.path);
      }
    }

    const sortedReasons = [...reasons.values()].sort((left, right) => {
      if (left.code < right.code) return -1;
      if (left.code > right.code) return 1;
      if (left.path < right.path) return -1;
      if (left.path > right.path) return 1;
      return 0;
    });

    return {
      status: sortedReasons.length === 0 ? 'consistent_by_declaration' : 'blocked',
      reasons: sortedReasons,
      checked: {
        inventoryFiles: copy.inventory.length,
        manifestEntries: copy.manifest.entries.length,
        ownedPaths: copy.ownedPaths.length,
        requiredPaths: copy.requiredPaths.length,
        preservedFiles: copy.preserved.length,
      },
      filesRead: false,
      contentVerified: false,
      hostActionExecuted: false,
      productAccepted: false,
      effects: [],
    };
  });
}
