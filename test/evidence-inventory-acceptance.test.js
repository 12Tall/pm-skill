import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import * as evidence from '../src/evidence-inventory.js';

const {assessEvidenceInventory, validateEvidenceInventory} = evidence;
const sha = (text) => createHash('sha256').update(text).digest('hex');
const makeFile = (path, text = path) => ({path, bytes: Buffer.byteLength(text), sha256: sha(text)});
const detachedFile = (entry) => ({path: entry.path, bytes: entry.bytes, sha256: entry.sha256});

function baseInventory() {
  const manifest = makeFile('handoff/MANIFEST.json', 'manifest-control');
  const ready = makeFile('handoff/READY.json', 'ready-control');
  const source = makeFile('src/module.js', 'module-source');
  const guide = makeFile('docs/指南 文件.md', 'guide');
  return {
    contract: 'pm.evidence-inventory',
    version: 1,
    controls: {manifestPath: manifest.path, readyPath: ready.path},
    inventory: [manifest, ready, source, guide],
    manifest: {
      entries: [detachedFile(source), detachedFile(guide)],
      exclusions: [manifest.path, ready.path],
    },
    ownedPaths: [manifest.path, ready.path, source.path, guide.path],
    requiredPaths: [source.path, guide.path],
    preserved: [detachedFile(source)],
  };
}

function clone(value) {
  return structuredClone(value);
}

function invalid(value, api = validateEvidenceInventory) {
  assert.throws(
    () => api(value),
    (error) => error instanceof Error && error.code === 'INVALID_ARGUMENT' && !(error instanceof RangeError) && !(error instanceof TypeError),
  );
}

function sortedReasons(reasons) {
  return [...reasons].sort((left, right) => {
    const byCode = left.code < right.code ? -1 : left.code > right.code ? 1 : 0;
    if (byCode !== 0) return byCode;
    return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
  });
}

function fixedPath(index) {
  const prefix = `p/${String(index).padStart(4, '0')}/`;
  return prefix + 'x'.repeat(300 - prefix.length);
}

function largeConsistentInventory(count) {
  const inventory = Array.from({length: count}, (_, index) => makeFile(fixedPath(index), `v-${index}`));
  const controls = {manifestPath: inventory[0].path, readyPath: inventory[1].path};
  return {
    contract: 'pm.evidence-inventory',
    version: 1,
    controls,
    inventory,
    manifest: {
      entries: inventory.slice(2).map(detachedFile),
      exclusions: [controls.manifestPath, controls.readyPath],
    },
    ownedPaths: inventory.map((entry) => entry.path),
    requiredPaths: [],
    preserved: [],
  };
}

function nullPrototypeArray(values) {
  const array = [...values];
  Object.setPrototypeOf(array, null);
  return array;
}

test('module namespace exposes exactly the two frozen-contract APIs', () => {
  assert.deepEqual(Object.keys(evidence), ['assessEvidenceInventory', 'validateEvidenceInventory']);
  assert.equal(typeof validateEvidenceInventory, 'function');
  assert.equal(typeof assessEvidenceInventory, 'function');
});

test('minimal control-only declaration is consistent and result objects are closed ordinary data', () => {
  const input = baseInventory();
  input.inventory = input.inventory.slice(0, 2);
  input.manifest.entries = [];
  input.ownedPaths = [input.controls.manifestPath, input.controls.readyPath];
  input.requiredPaths = [];
  input.preserved = [];
  const result = assessEvidenceInventory(input);
  assert.deepEqual(result, {
    status: 'consistent_by_declaration',
    reasons: [],
    checked: {inventoryFiles: 2, manifestEntries: 0, ownedPaths: 2, requiredPaths: 0, preservedFiles: 0},
    filesRead: false,
    contentVerified: false,
    hostActionExecuted: false,
    productAccepted: false,
    effects: [],
  });
  assert.deepEqual(Object.keys(result), ['status', 'reasons', 'checked', 'filesRead', 'contentVerified', 'hostActionExecuted', 'productAccepted', 'effects']);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.equal(Object.getPrototypeOf(result.checked), Object.prototype);
  assert.equal(Object.getPrototypeOf(result.reasons), Array.prototype);
});

test('one contradictory declaration yields the exact complete fourteen-code inventory', () => {
  const manifestControl = makeFile('c/manifest');
  const readyControl = makeFile('c/ready');
  const mismatchObserved = makeFile('m/mismatch', 'observed');
  const preservedObserved = makeFile('p/changed', 'observed');
  const input = {
    contract: 'pm.evidence-inventory',
    version: 1,
    controls: {manifestPath: manifestControl.path, readyPath: readyControl.path},
    inventory: [manifestControl, mismatchObserved, preservedObserved],
    manifest: {
      entries: [
        detachedFile(manifestControl),
        makeFile('m/unobserved'),
        makeFile(mismatchObserved.path, 'declared-different'),
      ],
      exclusions: [manifestControl.path, 'extra/exclusion'],
    },
    ownedPaths: [manifestControl.path, 'owned/unobserved'],
    requiredPaths: ['required/missing', manifestControl.path],
    preserved: [makeFile('p/unobserved'), makeFile(preservedObserved.path, 'declared-different')],
  };
  const expected = [
    {code: 'CONTROL_FILE_UNOBSERVED', path: readyControl.path},
    {code: 'CONTROL_PATH_NOT_OWNED', path: readyControl.path},
    {code: 'EXCLUDED_ENTRY_PRESENT', path: manifestControl.path},
    {code: 'EXCLUSION_MISSING', path: readyControl.path},
    {code: 'EXCLUSION_NOT_ALLOWED', path: 'extra/exclusion'},
    {code: 'MANIFEST_ENTRY_UNOBSERVED', path: 'm/unobserved'},
    {code: 'MANIFEST_METADATA_MISMATCH', path: mismatchObserved.path},
    {code: 'OWN_FILE_OMITTED', path: 'owned/unobserved'},
    {code: 'OWN_FILE_UNOBSERVED', path: 'owned/unobserved'},
    {code: 'PRESERVED_FILE_CHANGED', path: preservedObserved.path},
    {code: 'PRESERVED_FILE_UNOBSERVED', path: 'p/unobserved'},
    {code: 'REQUIRED_ENTRY_MISSING', path: 'required/missing'},
    {code: 'REQUIRED_FILE_UNOBSERVED', path: 'required/missing'},
    {code: 'REQUIRED_PATH_EXCLUDED', path: manifestControl.path},
  ];
  const result = assessEvidenceInventory(input);
  assert.equal(result.status, 'blocked');
  assert.deepEqual(result.reasons, expected);
  assert.deepEqual(result.checked, {inventoryFiles: 3, manifestEntries: 3, ownedPaths: 2, requiredPaths: 2, preservedFiles: 2});
  assert.equal(new Set(result.reasons.map(({code, path}) => `${code}\0${path}`)).size, 14);
  for (const reason of result.reasons) assert.deepEqual(Object.keys(reason), ['code', 'path']);
});

test('reason order uses default UTF-16 string ordering and ignores declaration order', () => {
  const input = baseInventory();
  const paths = ['sort/😀', 'sort/\ue000', 'sort/Z', 'sort/a'];
  input.manifest.exclusions.push(...paths);
  const first = assessEvidenceInventory(input);
  input.manifest.exclusions = [input.controls.readyPath, ...paths.reverse(), input.controls.manifestPath];
  const second = assessEvidenceInventory(input);
  const expectedPaths = ['sort/😀', 'sort/\ue000', 'sort/Z', 'sort/a'].sort();
  assert.deepEqual(first.reasons, second.reasons);
  assert.deepEqual(first.reasons, sortedReasons(first.reasons));
  assert.deepEqual(first.reasons.filter(({code}) => code === 'EXCLUSION_NOT_ALLOWED').map(({path}) => path), expectedPaths);
});

test('an extra CHECK exclusion cannot hide an owned manifest omission', () => {
  const input = baseInventory();
  const checkPath = 'handoff/CHECK.json';
  input.inventory.push(makeFile(checkPath));
  input.ownedPaths.push(checkPath);
  input.manifest.exclusions.push(checkPath);
  const reasons = assessEvidenceInventory(input).reasons.filter(({path}) => path === checkPath);
  assert.deepEqual(reasons, [
    {code: 'EXCLUSION_NOT_ALLOWED', path: checkPath},
    {code: 'OWN_FILE_OMITTED', path: checkPath},
  ]);
});

test('manifest missing observation is distinct from all metadata mismatch combinations', () => {
  const original = baseInventory();
  const path = original.requiredPaths[0];
  for (const patch of [{bytes: 0}, {sha256: '0'.repeat(64)}, {bytes: 0, sha256: '0'.repeat(64)}]) {
    const input = clone(original);
    Object.assign(input.manifest.entries.find((entry) => entry.path === path), patch);
    const codes = assessEvidenceInventory(input).reasons.filter((item) => item.path === path).map((item) => item.code);
    assert.deepEqual(codes, ['MANIFEST_METADATA_MISMATCH']);
  }
  const missing = clone(original);
  missing.inventory = missing.inventory.filter((entry) => entry.path !== path);
  const missingCodes = assessEvidenceInventory(missing).reasons.filter((item) => item.path === path).map((item) => item.code);
  assert.deepEqual(missingCodes, ['MANIFEST_ENTRY_UNOBSERVED', 'OWN_FILE_UNOBSERVED', 'PRESERVED_FILE_UNOBSERVED', 'REQUIRED_FILE_UNOBSERVED']);
});

test('preserved missing observation is distinct from bytes and hash changes', () => {
  const original = baseInventory();
  const path = original.preserved[0].path;
  for (const patch of [{bytes: 1}, {sha256: 'f'.repeat(64)}, {bytes: 1, sha256: 'f'.repeat(64)}]) {
    const input = clone(original);
    Object.assign(input.preserved[0], patch);
    const codes = assessEvidenceInventory(input).reasons.filter((item) => item.path === path).map((item) => item.code);
    assert.deepEqual(codes, ['PRESERVED_FILE_CHANGED']);
  }
  const missing = clone(original);
  missing.inventory = missing.inventory.filter((entry) => entry.path !== path);
  assert.ok(!assessEvidenceInventory(missing).reasons.some((item) => item.code === 'PRESERVED_FILE_CHANGED'));
});

test('required control contradiction retains exclusion and direct-entry diagnostics together', () => {
  const input = baseInventory();
  input.requiredPaths = [input.controls.manifestPath, input.controls.readyPath];
  const result = assessEvidenceInventory(input);
  assert.deepEqual(result.reasons, [
    {code: 'REQUIRED_ENTRY_MISSING', path: input.controls.manifestPath},
    {code: 'REQUIRED_ENTRY_MISSING', path: input.controls.readyPath},
    {code: 'REQUIRED_PATH_EXCLUDED', path: input.controls.manifestPath},
    {code: 'REQUIRED_PATH_EXCLUDED', path: input.controls.readyPath},
  ]);
});

test('validate returns relationship-invalid declarations unchanged while assess blocks them', () => {
  const input = baseInventory();
  input.manifest.exclusions.push('unapproved/path');
  input.requiredPaths.push(input.controls.readyPath);
  const output = validateEvidenceInventory(input);
  assert.deepEqual(output, input);
  assert.notEqual(output, input);
  assert.equal(assessEvidenceInventory(input).status, 'blocked');
});

test('every closed object layer rejects each missing key and an unknown key', () => {
  const cases = [
    {get: (value) => value, keys: ['contract', 'version', 'controls', 'inventory', 'manifest', 'ownedPaths', 'requiredPaths', 'preserved']},
    {get: (value) => value.controls, keys: ['manifestPath', 'readyPath']},
    {get: (value) => value.manifest, keys: ['entries', 'exclusions']},
    {get: (value) => value.inventory[0], keys: ['path', 'bytes', 'sha256']},
  ];
  for (const {get, keys} of cases) {
    for (const key of keys) {
      const input = baseInventory();
      delete get(input)[key];
      invalid(input);
    }
    const input = baseInventory();
    get(input).unknown = null;
    invalid(input);
  }
});

test('all six path-bearing collections reject duplicate paths, including different metadata', () => {
  const mutations = [
    (value) => value.inventory.push({...value.inventory[0], bytes: value.inventory[0].bytes + 1}),
    (value) => value.manifest.entries.push({...value.manifest.entries[0], sha256: '0'.repeat(64)}),
    (value) => value.manifest.exclusions.push(value.manifest.exclusions[0]),
    (value) => value.ownedPaths.push(value.ownedPaths[0]),
    (value) => value.requiredPaths.push(value.requiredPaths[0]),
    (value) => value.preserved.push({...value.preserved[0], bytes: value.preserved[0].bytes + 1}),
  ];
  for (const mutate of mutations) {
    const input = baseInventory();
    mutate(input);
    invalid(input);
    invalid(input, assessEvidenceInventory);
  }
});

test('unsupported scalars and exact contract/version types fail through both APIs', () => {
  const mutations = [
    (value) => { value.contract = new String('pm.evidence-inventory'); },
    (value) => { value.version = 1n; },
    (value) => { value.version = true; },
    (value) => { value.inventory[0].bytes = undefined; },
    (value) => { value.inventory[0].bytes = () => 1; },
    (value) => { value.inventory[0].sha256 = Symbol('hash'); },
  ];
  for (const mutate of mutations) {
    const input = baseInventory();
    mutate(input);
    invalid(input);
    invalid(input, assessEvidenceInventory);
  }
});

test('Bytes exact boundaries and Sha256 lexical form are enforced independently', () => {
  for (const bytes of [0, Number.MAX_SAFE_INTEGER]) {
    const input = baseInventory();
    input.inventory[0].bytes = bytes;
    assert.equal(validateEvidenceInventory(input).inventory[0].bytes, bytes);
  }
  for (const bytes of [-0, -1, 0.1, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
    const input = baseInventory();
    input.inventory[0].bytes = bytes;
    invalid(input);
  }
  for (const hash of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), `${'a'.repeat(64)}\n`, ` ${'a'.repeat(64)}`, 'g'.repeat(64)]) {
    const input = baseInventory();
    input.inventory[0].sha256 = hash;
    invalid(input);
  }
});

test('Path accepts exact 300 UTF-16 units, Chinese, internal spaces, emoji, case, normalization and __proto__', () => {
  const exact300 = 'a'.repeat(298) + '😀';
  assert.equal(exact300.length, 300);
  const accepted = ['中文/内部 空格', 'Case/Name', 'case/Name', 'n/é', 'n/é', 'emoji/😀', '__proto__', exact300];
  const input = baseInventory();
  input.requiredPaths = accepted;
  const output = validateEvidenceInventory(input);
  assert.deepEqual(output.requiredPaths, accepted);
  assert.equal(Object.getPrototypeOf(output), Object.prototype);
});

test('Path rejects trim, ASCII controls, DEL, separators, dot segments, lone surrogates and 301 units', () => {
  const rejected = [
    '', ' a', 'a ', '\u00a0a', 'a\u00a0', 'a\tb', 'a\nb', 'a\u0000b', 'a\u007fb',
    'a\\b', 'a:b', '/a', 'a/', 'a//b', '.', '..', './a', 'a/.', 'a/../b',
    '\ud800', '\udc00', 'a/\ud800', 'a'.repeat(299) + '😀',
  ];
  for (const path of rejected) {
    const input = baseInventory();
    input.requiredPaths = [path];
    invalid(input);
  }
});

test('plain, null-prototype and frozen objects plus null-prototype arrays are accepted', () => {
  const input = baseInventory();
  const root = Object.assign(Object.create(null), input);
  root.controls = Object.freeze(Object.assign(Object.create(null), input.controls));
  root.inventory = nullPrototypeArray(input.inventory.map((entry) => Object.freeze(Object.assign(Object.create(null), entry))));
  root.manifest = Object.assign(Object.create(null), {
    entries: nullPrototypeArray(input.manifest.entries.map((entry) => Object.assign(Object.create(null), entry))),
    exclusions: nullPrototypeArray(input.manifest.exclusions),
  });
  root.ownedPaths = nullPrototypeArray(input.ownedPaths);
  root.requiredPaths = nullPrototypeArray(input.requiredPaths);
  root.preserved = nullPrototypeArray(input.preserved.map((entry) => Object.assign(Object.create(null), entry)));
  Object.freeze(root.inventory);
  Object.freeze(root.manifest.entries);
  Object.freeze(root.manifest.exclusions);
  Object.freeze(root.ownedPaths);
  Object.freeze(root.requiredPaths);
  Object.freeze(root.preserved);
  Object.freeze(root.manifest);
  Object.freeze(root);
  const output = validateEvidenceInventory(root);
  assert.equal(Object.getPrototypeOf(output), Object.prototype);
  assert.equal(Object.getPrototypeOf(output.inventory), Array.prototype);
  assert.equal(Object.getPrototypeOf(output.inventory[0]), Object.prototype);
  assert.deepEqual(output, input);
});

test('object and array accessors are rejected without any getter invocation', () => {
  let calls = 0;
  const objectAccessor = baseInventory();
  Object.defineProperty(objectAccessor.controls, 'readyPath', {enumerable: true, get() { calls += 1; return 'x/y'; }});
  invalid(objectAccessor);
  const arrayAccessor = baseInventory();
  Object.defineProperty(arrayAccessor.ownedPaths, '0', {enumerable: true, get() { calls += 1; return 'x/y'; }});
  invalid(arrayAccessor);
  assert.equal(calls, 0);
});

test('symbols, non-enumerable business fields, sparse/extended arrays and foreign prototypes reject', () => {
  const variants = [];
  const symbolObject = baseInventory();
  symbolObject.controls[Symbol('hidden')] = true;
  variants.push(symbolObject);
  const symbolArray = baseInventory();
  symbolArray.requiredPaths[Symbol('hidden')] = true;
  variants.push(symbolArray);
  const nonEnumerable = baseInventory();
  Object.defineProperty(nonEnumerable.controls, 'hidden', {value: true});
  variants.push(nonEnumerable);
  const sparse = baseInventory();
  sparse.requiredPaths = Array(2);
  variants.push(sparse);
  const extended = baseInventory();
  extended.requiredPaths.extra = true;
  variants.push(extended);
  const foreign = baseInventory();
  foreign.controls = Object.create({manifestPath: 'x', readyPath: 'y'});
  foreign.controls.manifestPath = 'c/manifest';
  foreign.controls.readyPath = 'c/ready';
  variants.push(foreign);
  for (const value of variants) invalid(value);
});

test('cycles reject while shared non-cyclic File objects lose aliasing in the detached copy', () => {
  const cyclic = baseInventory();
  cyclic.inventory.push(cyclic);
  invalid(cyclic);
  const input = baseInventory();
  const shared = input.inventory[2];
  input.manifest.entries[0] = shared;
  input.preserved[0] = shared;
  const output = validateEvidenceInventory(input);
  assert.notEqual(output.inventory[2], output.manifest.entries[0]);
  assert.notEqual(output.inventory[2], output.preserved[0]);
  assert.notEqual(output.manifest.entries[0], output.preserved[0]);
});

test('12000-deep malformed input is converted to INVALID_ARGUMENT by both APIs', () => {
  let deep = null;
  for (let index = 0; index < 12_000; index += 1) deep = {next: deep};
  const input = baseInventory();
  input.unexpected = deep;
  invalid(input);
  invalid(input, assessEvidenceInventory);
});

test('reachable array boundary accepts 1000 paths and rejects 1001', () => {
  const accepted = baseInventory();
  accepted.requiredPaths = Array.from({length: 1_000}, (_, index) => `r/${index}`);
  assert.equal(validateEvidenceInventory(accepted).requiredPaths.length, 1_000);
  const rejected = baseInventory();
  rejected.requiredPaths = Array.from({length: 1_001}, (_, index) => `r/${index}`);
  invalid(rejected);
});

test('reachable cumulative string budget accepts a large valid declaration below one million units', () => {
  const input = largeConsistentInventory(900);
  const result = assessEvidenceInventory(input);
  assert.equal(result.status, 'consistent_by_declaration');
  assert.deepEqual(result.checked, {inventoryFiles: 900, manifestEntries: 898, ownedPaths: 900, requiredPaths: 0, preservedFiles: 0});
});

test('reachable cumulative string budget rejects a valid-shape declaration above one million units', () => {
  invalid(largeConsistentInventory(980));
  invalid(largeConsistentInventory(980), assessEvidenceInventory);
});

test('generic object-key, key-name and node overflows reject without claiming unreachable valid schema boundaries', () => {
  invalid(Object.fromEntries(Array.from({length: 101}, (_, index) => [`k${index}`, null])));
  invalid({['k'.repeat(301)]: null});
  const tooManyNodes = Object.fromEntries(
    Array.from({length: 100}, (_, index) => [`k${index}`, Array(200).fill(null)]),
  );
  invalid(tooManyNodes);
});

test('both APIs are deterministic, nonmutating and fresh across repeated calls', () => {
  const input = baseInventory();
  const before = clone(input);
  const validatedA = validateEvidenceInventory(input);
  const validatedB = validateEvidenceInventory(input);
  const assessedA = assessEvidenceInventory(input);
  const assessedB = assessEvidenceInventory(input);
  assert.deepEqual(input, before);
  assert.deepEqual(validatedA, validatedB);
  assert.deepEqual(assessedA, assessedB);
  assert.notEqual(validatedA, validatedB);
  assert.notEqual(validatedA.inventory, validatedB.inventory);
  assert.notEqual(assessedA, assessedB);
  validatedA.inventory[0].path = 'mutated/path';
  assert.deepEqual(input, before);
  assert.notEqual(validatedB.inventory[0].path, 'mutated/path');
});

test('fabricated consistency remains declaration-only with every side-effect flag negative', () => {
  const fabricated = baseInventory();
  for (const entry of [...fabricated.inventory, ...fabricated.manifest.entries, ...fabricated.preserved]) {
    entry.bytes = 7;
    entry.sha256 = '0'.repeat(64);
  }
  const result = assessEvidenceInventory(fabricated);
  assert.equal(result.status, 'consistent_by_declaration');
  assert.equal(result.filesRead, false);
  assert.equal(result.contentVerified, false);
  assert.equal(result.hostActionExecuted, false);
  assert.equal(result.productAccepted, false);
  assert.deepEqual(result.effects, []);
});
