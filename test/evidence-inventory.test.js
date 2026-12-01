import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {assessEvidenceInventory, validateEvidenceInventory} from '../src/evidence-inventory.js';

const hash = (text) => createHash('sha256').update(text).digest('hex');
const file = (path, text = path) => ({path, bytes: Buffer.byteLength(text), sha256: hash(text)});

function validInventory() {
  const manifestControl = file('reports/EVIDENCE-MANIFEST.json');
  const readyControl = file('reports/READY.json');
  const source = file('src/evidence-inventory.js', 'source');
  const extra = file('notes/额外 文件.txt', 'extra');
  return {
    contract: 'pm.evidence-inventory',
    version: 1,
    controls: {
      manifestPath: manifestControl.path,
      readyPath: readyControl.path,
    },
    inventory: [manifestControl, readyControl, source, extra],
    manifest: {
      entries: [{...source}],
      exclusions: [manifestControl.path, readyControl.path],
    },
    ownedPaths: [manifestControl.path, readyControl.path, source.path],
    requiredPaths: [source.path],
    preserved: [{...source}],
  };
}

function clone(value) {
  return structuredClone(value);
}

function expectInvalid(value, api = validateEvidenceInventory) {
  assert.throws(() => api(value), (error) => error instanceof Error && error.code === 'INVALID_ARGUMENT');
}

function reason(result, code, path) {
  assert.ok(result.reasons.some((item) => item.code === code && item.path === path), `${code}:${path}`);
}

function removeFile(files, path) {
  return files.filter((item) => item.path !== path);
}

test('complete declaration is consistent while controls stay outside manifest and extra observations are allowed', () => {
  const input = validInventory();
  assert.deepEqual(assessEvidenceInventory(input), {
    status: 'consistent_by_declaration',
    reasons: [],
    checked: {inventoryFiles: 4, manifestEntries: 1, ownedPaths: 3, requiredPaths: 1, preservedFiles: 1},
    filesRead: false,
    contentVerified: false,
    hostActionExecuted: false,
    productAccepted: false,
    effects: [],
  });
});

test('CONTROL_FILE_UNOBSERVED is reported for an unobserved control', () => {
  const input = validInventory();
  input.inventory = removeFile(input.inventory, input.controls.readyPath);
  reason(assessEvidenceInventory(input), 'CONTROL_FILE_UNOBSERVED', input.controls.readyPath);
});

test('CONTROL_PATH_NOT_OWNED is reported for a control missing from owned paths', () => {
  const input = validInventory();
  input.ownedPaths = input.ownedPaths.filter((path) => path !== input.controls.readyPath);
  reason(assessEvidenceInventory(input), 'CONTROL_PATH_NOT_OWNED', input.controls.readyPath);
});

test('EXCLUSION_MISSING is reported for each allowed control exclusion that is absent', () => {
  const input = validInventory();
  input.manifest.exclusions = [input.controls.manifestPath];
  reason(assessEvidenceInventory(input), 'EXCLUSION_MISSING', input.controls.readyPath);
});

test('EXCLUSION_NOT_ALLOWED is reported for an extra exclusion', () => {
  const input = validInventory();
  input.manifest.exclusions.push('reports/CHECK.json');
  reason(assessEvidenceInventory(input), 'EXCLUSION_NOT_ALLOWED', 'reports/CHECK.json');
});

test('EXCLUDED_ENTRY_PRESENT is reported when any excluded path is a manifest entry', () => {
  const input = validInventory();
  input.manifest.entries.push(input.inventory[0]);
  reason(assessEvidenceInventory(input), 'EXCLUDED_ENTRY_PRESENT', input.controls.manifestPath);
});

test('OWN_FILE_UNOBSERVED is reported for an owned path absent from observations', () => {
  const input = validInventory();
  input.inventory = removeFile(input.inventory, 'src/evidence-inventory.js');
  reason(assessEvidenceInventory(input), 'OWN_FILE_UNOBSERVED', 'src/evidence-inventory.js');
});

test('OWN_FILE_OMITTED is not suppressed by an unapproved exclusion', () => {
  const input = validInventory();
  input.manifest.entries = [];
  input.requiredPaths = [];
  input.preserved = [];
  input.manifest.exclusions.push('src/evidence-inventory.js');
  const result = assessEvidenceInventory(input);
  reason(result, 'OWN_FILE_OMITTED', 'src/evidence-inventory.js');
  reason(result, 'EXCLUSION_NOT_ALLOWED', 'src/evidence-inventory.js');
});

test('REQUIRED_FILE_UNOBSERVED is reported independently from manifest presence', () => {
  const input = validInventory();
  input.inventory = removeFile(input.inventory, 'src/evidence-inventory.js');
  reason(assessEvidenceInventory(input), 'REQUIRED_FILE_UNOBSERVED', 'src/evidence-inventory.js');
});

test('REQUIRED_ENTRY_MISSING is reported even if observed metadata is correct', () => {
  const input = validInventory();
  input.manifest.entries = [];
  reason(assessEvidenceInventory(input), 'REQUIRED_ENTRY_MISSING', 'src/evidence-inventory.js');
});

test('REQUIRED_PATH_EXCLUDED preserves an impossible direct requirement on a control path', () => {
  const input = validInventory();
  input.requiredPaths.push(input.controls.readyPath);
  const result = assessEvidenceInventory(input);
  reason(result, 'REQUIRED_PATH_EXCLUDED', input.controls.readyPath);
  reason(result, 'REQUIRED_ENTRY_MISSING', input.controls.readyPath);
});

test('MANIFEST_ENTRY_UNOBSERVED is used instead of metadata mismatch when observation is missing', () => {
  const input = validInventory();
  input.inventory = removeFile(input.inventory, 'src/evidence-inventory.js');
  const result = assessEvidenceInventory(input);
  reason(result, 'MANIFEST_ENTRY_UNOBSERVED', 'src/evidence-inventory.js');
  assert.ok(!result.reasons.some((item) => item.code === 'MANIFEST_METADATA_MISMATCH'));
});

test('MANIFEST_METADATA_MISMATCH covers bytes-only, sha-only, and both-field changes', () => {
  for (const changed of [
    {bytes: 99},
    {sha256: hash('different')},
    {bytes: 99, sha256: hash('different')},
  ]) {
    const input = validInventory();
    Object.assign(input.manifest.entries[0], changed);
    reason(assessEvidenceInventory(input), 'MANIFEST_METADATA_MISMATCH', 'src/evidence-inventory.js');
  }
});

test('PRESERVED_FILE_UNOBSERVED is used instead of changed when observation is missing', () => {
  const input = validInventory();
  input.inventory = removeFile(input.inventory, 'src/evidence-inventory.js');
  const result = assessEvidenceInventory(input);
  reason(result, 'PRESERVED_FILE_UNOBSERVED', 'src/evidence-inventory.js');
  assert.ok(!result.reasons.some((item) => item.code === 'PRESERVED_FILE_CHANGED'));
});

test('PRESERVED_FILE_CHANGED covers bytes-only, sha-only, and both-field changes', () => {
  for (const changed of [
    {bytes: 99},
    {sha256: hash('different')},
    {bytes: 99, sha256: hash('different')},
  ]) {
    const input = validInventory();
    Object.assign(input.preserved[0], changed);
    reason(assessEvidenceInventory(input), 'PRESERVED_FILE_CHANGED', 'src/evidence-inventory.js');
  }
});

test('multiple reasons are complete, unique, sorted, order-independent, and checked counts remain exact', () => {
  const first = validInventory();
  first.inventory = [first.inventory[3], first.inventory[0]];
  first.manifest.entries.push(file('missing/z.txt'));
  first.manifest.exclusions = ['reports/CHECK.json'];
  first.ownedPaths = [...first.ownedPaths].reverse();
  first.requiredPaths = [first.controls.readyPath, ...first.requiredPaths];
  const second = clone(first);
  second.inventory.reverse();
  second.manifest.entries.reverse();
  second.ownedPaths.reverse();
  second.requiredPaths.reverse();
  const a = assessEvidenceInventory(first);
  const b = assessEvidenceInventory(second);
  assert.equal(a.status, 'blocked');
  assert.deepEqual(a.reasons, b.reasons);
  assert.deepEqual(a.reasons, [...a.reasons].sort((x, y) => x.code < y.code ? -1 : x.code > y.code ? 1 : x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  assert.equal(new Set(a.reasons.map((item) => `${item.code}\0${item.path}`)).size, a.reasons.length);
  assert.deepEqual(a.checked, {inventoryFiles: 2, manifestEntries: 2, ownedPaths: 3, requiredPaths: 2, preservedFiles: 1});
});

test('root, controls, manifest, and file objects reject missing and unknown fields', () => {
  for (const mutate of [
    (value) => { delete value.contract; },
    (value) => { value.extra = true; },
    (value) => { delete value.controls.readyPath; },
    (value) => { value.controls.extra = true; },
    (value) => { delete value.manifest.entries; },
    (value) => { value.manifest.extra = true; },
    (value) => { delete value.inventory[0].bytes; },
    (value) => { value.inventory[0].extra = true; },
  ]) {
    const input = validInventory();
    mutate(input);
    expectInvalid(input);
  }
});

test('contract, version, collection types, and scalar types are exact', () => {
  for (const mutate of [
    (value) => { value.contract = 'pm.evidence-inventory.v1'; },
    (value) => { value.version = 2; },
    (value) => { value.version = '1'; },
    (value) => { value.inventory = {}; },
    (value) => { value.manifest.exclusions = 'x'; },
    (value) => { value.inventory[0].bytes = '1'; },
    (value) => { value.inventory[0].sha256 = null; },
  ]) {
    const input = validInventory();
    mutate(input);
    expectInvalid(input);
  }
});

test('every Files and Paths collection rejects duplicate paths while cross-collection equality remains valid', () => {
  for (const mutate of [
    (value) => { value.inventory.push({...value.inventory[0], bytes: 999}); },
    (value) => { value.manifest.entries.push({...value.manifest.entries[0], sha256: hash('other')}); },
    (value) => { value.manifest.exclusions.push(value.manifest.exclusions[0]); },
    (value) => { value.ownedPaths.push(value.ownedPaths[0]); },
    (value) => { value.requiredPaths.push(value.requiredPaths[0]); },
    (value) => { value.preserved.push({...value.preserved[0], bytes: 999}); },
  ]) {
    const input = validInventory();
    mutate(input);
    expectInvalid(input);
  }
  assert.doesNotThrow(() => validateEvidenceInventory(validInventory()));
});

test('bytes accept zero and MAX_SAFE_INTEGER but reject negative zero and unsafe or fractional numbers', () => {
  for (const accepted of [0, Number.MAX_SAFE_INTEGER]) {
    const input = validInventory();
    input.inventory[0].bytes = accepted;
    assert.doesNotThrow(() => validateEvidenceInventory(input));
  }
  for (const rejected of [-0, -1, Number.MAX_SAFE_INTEGER + 1, 1.5, NaN, Infinity]) {
    const input = validInventory();
    input.inventory[0].bytes = rejected;
    expectInvalid(input);
  }
});

test('sha256 requires exactly lowercase ASCII hex without whitespace or newline', () => {
  for (const sha256 of ['A'.repeat(64), `${'a'.repeat(64)}\n`, ` ${'a'.repeat(64)}`, 'a'.repeat(63), 'g'.repeat(64)]) {
    const input = validInventory();
    input.inventory[0].sha256 = sha256;
    expectInvalid(input);
  }
});

test('paths accept Chinese, internal spaces, emoji, case and normalization distinctions', () => {
  const input = validInventory();
  const paths = ['资料/证据 文件.txt', 'Case/A', 'case/A', 'unicode/é', 'unicode/é', 'emoji/😀.txt'];
  input.inventory.push(...paths.map((path) => file(path)));
  assert.deepEqual(validateEvidenceInventory(input).inventory.slice(-paths.length).map((item) => item.path), paths);
});

test('paths reject empty, trimmed, controls, unpaired surrogates, backslash, colon, and invalid segments', () => {
  const rejected = ['', ' a', 'a ', 'a\tb', 'a\u007fb', 'a\\b', 'a:b', '/a', 'a/', 'a//b', './a', 'a/./b', '../a', 'a/../b', '\ud800/x', '\udc00/x', 'a'.repeat(301)];
  for (const path of rejected) {
    const input = validInventory();
    input.inventory[0].path = path;
    expectInvalid(input);
  }
});

test('controls must be distinct valid paths', () => {
  const input = validInventory();
  input.controls.readyPath = input.controls.manifestPath;
  expectInvalid(input);
});

test('plain, null-prototype, and frozen data are accepted and returned as detached ordinary data', () => {
  const input = validInventory();
  const shared = input.inventory[2];
  input.inventory[2] = shared;
  input.manifest.entries[0] = shared;
  const nullRoot = Object.assign(Object.create(null), input);
  nullRoot.controls = Object.freeze(Object.assign(Object.create(null), input.controls));
  nullRoot.inventory = Object.freeze(input.inventory.map((item) => Object.freeze(Object.assign(Object.create(null), item))));
  nullRoot.manifest = Object.freeze({entries: nullRoot.inventory.slice(2, 3), exclusions: Object.freeze([...input.manifest.exclusions])});
  nullRoot.preserved = [nullRoot.inventory[2]];
  const output = validateEvidenceInventory(Object.freeze(nullRoot));
  assert.equal(Object.getPrototypeOf(output), Object.prototype);
  assert.equal(Object.getPrototypeOf(output.controls), Object.prototype);
  assert.notEqual(output, nullRoot);
  assert.notEqual(output.inventory[2], output.manifest.entries[0]);
  assert.notEqual(output.inventory[2], output.preserved[0]);
  output.controls.readyPath = 'changed/path';
  assert.equal(nullRoot.controls.readyPath, 'reports/READY.json');
});

test('both APIs leave mutable inputs unchanged and return fresh detached outputs', () => {
  const input = validInventory();
  const before = clone(input);
  const first = validateEvidenceInventory(input);
  const second = validateEvidenceInventory(input);
  assessEvidenceInventory(input);
  assert.deepEqual(input, before);
  assert.notEqual(first, second);
  assert.notEqual(first.inventory, input.inventory);
  assert.notEqual(first.inventory[0], input.inventory[0]);
});

test('accessors are rejected without invocation', () => {
  const input = validInventory();
  let calls = 0;
  Object.defineProperty(input, 'extra', {enumerable: true, get() { calls += 1; return 1; }});
  expectInvalid(input);
  assert.equal(calls, 0);
});

test('symbol keys, non-enumerable fields, sparse arrays, extra array fields, and other prototypes are rejected', () => {
  const variants = [];
  const symbol = validInventory();
  symbol[Symbol('x')] = true;
  variants.push(symbol);
  const hidden = validInventory();
  Object.defineProperty(hidden, 'hidden', {value: true});
  variants.push(hidden);
  const sparse = validInventory();
  sparse.ownedPaths = new Array(1);
  variants.push(sparse);
  const extended = validInventory();
  extended.ownedPaths.extra = true;
  variants.push(extended);
  const dated = validInventory();
  dated.controls = new Date();
  variants.push(dated);
  for (const input of variants) expectInvalid(input);
});

test('cycles are rejected while non-cyclic shared children are copied independently', () => {
  const cyclic = validInventory();
  cyclic.loop = cyclic;
  expectInvalid(cyclic);
  const input = validInventory();
  const shared = input.inventory[2];
  input.manifest.entries[0] = shared;
  input.preserved[0] = shared;
  const output = validateEvidenceInventory(input);
  assert.notEqual(output.inventory[2], output.manifest.entries[0]);
  assert.notEqual(output.manifest.entries[0], output.preserved[0]);
});

test('depth limit and a 12000-level malformed object are rejected with INVALID_ARGUMENT, not native overflow', () => {
  let depthNine = null;
  for (let index = 0; index < 10; index += 1) depthNine = {next: depthNine};
  expectInvalid(depthNine);
  let veryDeep = null;
  for (let index = 0; index < 12_000; index += 1) veryDeep = {next: veryDeep};
  expectInvalid(veryDeep);
  expectInvalid(veryDeep, assessEvidenceInventory);
});

test('node, string, object-key, property-name, and array limits are enforced', () => {
  const tooManyNodes = Array.from({length: 1_000}, () => Array(20).fill(null));
  expectInvalid(tooManyNodes);
  expectInvalid({value: 'x'.repeat(1_000_001)});
  expectInvalid(Object.fromEntries(Array.from({length: 101}, (_, index) => [`k${index}`, null])));
  expectInvalid({['k'.repeat(301)]: null});
  expectInvalid(Array(1_001).fill(null));
});

test('maximum generic boundaries do not bypass narrower closed schema restrictions', () => {
  expectInvalid({value: 'x'.repeat(1_000_000)});
  expectInvalid(Array(1_000).fill(null));
  const input = validInventory();
  input.ownedPaths = Array.from({length: 1_000}, (_, index) => `p/${index}`);
  assert.doesNotThrow(() => validateEvidenceInventory(input));
});

test('validate accepts structurally valid relationship errors while assess blocks them', () => {
  const input = validInventory();
  input.manifest.exclusions.push('reports/CHECK.json');
  const copy = validateEvidenceInventory(input);
  assert.deepEqual(copy, input);
  assert.equal(assessEvidenceInventory(input).status, 'blocked');
});

test('both APIs reject every structurally invalid input with INVALID_ARGUMENT', () => {
  const input = validInventory();
  input.inventory[0].sha256 = 'bad';
  expectInvalid(input, validateEvidenceInventory);
  expectInvalid(input, assessEvidenceInventory);
});

test('assessment is declaration-only and never claims I/O, content verification, host action, effects, or acceptance', () => {
  const fabricated = validInventory();
  for (const item of [...fabricated.inventory, ...fabricated.manifest.entries, ...fabricated.preserved]) {
    item.bytes = 123;
    item.sha256 = '0'.repeat(64);
  }
  const result = assessEvidenceInventory(fabricated);
  assert.equal(result.status, 'consistent_by_declaration');
  assert.equal(result.filesRead, false);
  assert.equal(result.contentVerified, false);
  assert.equal(result.hostActionExecuted, false);
  assert.equal(result.productAccepted, false);
  assert.deepEqual(result.effects, []);
});
