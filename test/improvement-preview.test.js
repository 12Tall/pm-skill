import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createImprovementPreview } from '../src/improvement-preview.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'improvement-preview.js');
const TEST_ROOT = mkdtempSync(path.join(os.tmpdir(), 'improvement-preview-test-'));
const RECEIPT_ROOT = process.env.PM_IMPROVEMENT_PREVIEW_RECEIPTS
  ? path.resolve(process.env.PM_IMPROVEMENT_PREVIEW_RECEIPTS)
  : path.join(TEST_ROOT, 'child-receipts');
try {
  mkdirSync(RECEIPT_ROOT, { recursive: true });
} catch (error) {
  // The after() hook below is not registered yet; do not leak TEST_ROOT.
  rmSync(TEST_ROOT, { recursive: true, force: true });
  throw error;
}
const childReceipts = [];
let childSequence = 0;

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function cleanEnvironment(extra = {}) {
  const environment = { ...process.env, ...extra };
  delete environment.NODE_OPTIONS;
  delete environment.NODE_NO_WARNINGS;
  delete environment.NODE_REDIRECT_WARNINGS;
  delete environment.NODE_PENDING_DEPRECATION;
  return environment;
}

function runCli(args, options = {}) {
  childSequence += 1;
  const id = `cli-${String(childSequence).padStart(3, '0')}`;
  const started = process.hrtime.bigint();
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: options.cwd ?? ROOT,
    env: cleanEnvironment(options.env),
    encoding: null,
    timeout: options.timeoutMs ?? 10000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
  const stdout = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0);
  const stderr = Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.alloc(0);
  const stdoutPath = path.join(RECEIPT_ROOT, `${id}.stdout.bin`);
  const stderrPath = path.join(RECEIPT_ROOT, `${id}.stderr.bin`);
  writeFileSync(stdoutPath, stdout);
  writeFileSync(stderrPath, stderr);
  const receipt = {
    id,
    binary: process.execPath,
    argv: [CLI, ...args],
    cwd: options.cwd ?? ROOT,
    version: { execPath: process.execPath, node: process.version },
    timeoutMs: options.timeoutMs ?? 10000,
    durationMs,
    exit: result.status,
    signal: result.signal,
    error: result.error ? { name: result.error.name, code: result.error.code ?? null, message: result.error.message } : null,
    stdout: { path: stdoutPath, bytes: stdout.length, sha256: sha256(stdout) },
    stderr: { path: stderrPath, bytes: stderr.length, sha256: sha256(stderr) },
  };
  const receiptPath = path.join(RECEIPT_ROOT, `${id}.json`);
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  childReceipts.push({ id, receiptPath });
  writeFileSync(path.join(RECEIPT_ROOT, 'INDEX.json'), `${JSON.stringify({ receipts: childReceipts }, null, 2)}\n`);
  return { ...result, stdout, stderr, receiptPath };
}

function fixture(overrides = {}) {
  const base = {
    schemaVersion: 1,
    taskId: 'T022',
    title: 'Offline improvement preview',
    synthetic: true,
    changeType: 'functional',
    baseCommit: '1111111111111111111111111111111111111111',
    headCommit: '2222222222222222222222222222222222222222',
    baselineReason: null,
    acceptance: {
      status: 'accepted',
      evidence: ['docs/improvement-preview.md', 'test/improvement-preview.test.js'],
    },
    items: [
      {
        id: 'ITEM-B',
        point: 'Render declared evidence',
        before: 'No deterministic preview was available.',
        after: 'A deterministic offline preview is available.',
        evidence: ['test/improvement-preview.test.js', 'docs/improvement-preview.md'],
        limitations: ['References are declared and are not read.'],
      },
      {
        id: 'ITEM-A',
        point: 'Show before and after text',
        before: 'Comparison text was assembled manually.',
        after: 'Comparison text is rendered from closed JSON.',
        evidence: ['docs/improvement-preview.md'],
        limitations: [],
      },
    ],
    screenshots: {
      status: 'not_applicable',
      reason: 'This synthetic CLI example has no visual change.',
      pairs: [],
    },
  };
  return Object.assign(base, overrides);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function expectCode(code, callback) {
  assert.throws(callback, (error) => error?.code === code);
}

function writeJson(name, value) {
  const filePath = path.join(TEST_ROOT, name);
  writeFileSync(filePath, `${JSON.stringify(value)}\n`);
  return filePath;
}

function parseCliError(result) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout.length, 0);
  const text = result.stderr.toString('utf8');
  assert.match(text, /^\{"error":\{"code":"[A-Z_]+","message":"[^\n]+"\}\}\n$/);
  return JSON.parse(text).error;
}

function sumStrings(value) {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + sumStrings(item), 0);
  if (value && typeof value === 'object') {
    return Object.values(value).reduce((sum, item) => sum + sumStrings(item), 0);
  }
  return 0;
}

function makeItems(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `I${String(index).padStart(2, '0')}`,
    point: `Point ${index}`,
    before: `Before ${index}`,
    after: `After ${index}`,
    evidence: ['docs/improvement-preview.md'],
    limitations: [],
  }));
}

function makePair(index, baseCommit = '1111111111111111111111111111111111111111', headCommit = '2222222222222222222222222222222222222222') {
  return {
    id: `PAIR-${index}`,
    caption: `Synthetic comparison ${index}`,
    before: {
      path: `docs/images/before-${index}.png`,
      commit: baseCommit,
      sha256: `${index}`.padStart(64, 'a').slice(-64),
      context: `Before context ${index}`,
    },
    after: {
      path: `docs/images/after-${index}.webp`,
      commit: headCommit,
      sha256: `${index}`.padStart(64, 'b').slice(-64),
      context: `After context ${index}`,
    },
  };
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

test('renders canonical detached output with fixed declarations', () => {
  const input = deepFreeze(fixture());
  const preview = createImprovementPreview(input);
  assert.equal(preview.contract, 'pm.improvement-preview');
  assert.equal(preview.version, 1);
  assert.deepEqual(preview.verification, {
    acceptance: 'declared_only', commits: 'not_checked', evidence: 'not_read', screenshots: 'not_read',
  });
  assert.deepEqual(preview.publication, { status: 'not_run', reason: 'offline_preview_only' });
  assert.deepEqual(preview.input.items.map((item) => item.id), ['ITEM-A', 'ITEM-B']);
  assert.deepEqual(preview.input.acceptance.evidence, ['docs/improvement-preview.md', 'test/improvement-preview.test.js']);
  assert.match(preview.markdown, /SYNTHETIC TEST ONLY/);
  assert.match(preview.markdown, /declared as accepted.*not independently verified/);
  assert.match(preview.markdown, /not packaged, uploaded, or published/);
  preview.input.items[0].evidence.push('README.md');
  assert.equal(input.items[1].evidence.length, 1);
});

test('equivalent key, item, pair, and evidence order produces identical output', () => {
  const left = fixture({
    screenshots: { status: 'provided', reason: null, pairs: [makePair(2), makePair(1)] },
  });
  const right = {
    screenshots: { pairs: [makePair(1), makePair(2)], reason: null, status: 'provided' },
    items: [...left.items].reverse().map((item) => ({
      limitations: item.limitations,
      evidence: [...item.evidence].reverse(),
      after: item.after,
      before: item.before,
      point: item.point,
      id: item.id,
    })),
    acceptance: { evidence: [...left.acceptance.evidence].reverse(), status: 'accepted' },
    baselineReason: null,
    headCommit: left.headCommit,
    baseCommit: left.baseCommit,
    changeType: left.changeType,
    synthetic: left.synthetic,
    title: left.title,
    taskId: left.taskId,
    schemaVersion: 1,
  };
  assert.deepEqual(createImprovementPreview(left), createImprovementPreview(right));
});

test('supports missing baselines and all screenshot statuses without inventing before text', () => {
  const noBase = fixture({
    baseCommit: null,
    baselineReason: 'This is the first declared preview.',
    items: fixture().items.map((item) => ({ ...item, before: null })),
    screenshots: { status: 'missing', reason: 'A screenshot is applicable but was not supplied.', pairs: [] },
  });
  const preview = createImprovementPreview(noBase);
  assert.match(preview.markdown, /Base commit:\*\* unavailable/);
  assert.match(preview.markdown, /Unavailable because no base was supplied/);
  assert.match(preview.markdown, /A screenshot is applicable but was not supplied/);

  const provided = createImprovementPreview(fixture({
    screenshots: { status: 'provided', reason: null, pairs: [makePair(0)] },
  }));
  assert.match(provided.markdown, /Before context 0/);
  assert.match(provided.markdown, /After context 0/);
  assert.match(provided.markdown, /docs\/images\/before\-0\.png/);
});

test('escapes human Markdown and HTML while constructing only encoded restricted links', () => {
  const input = fixture({
    title: '<script>*title*</script>',
    acceptance: { status: 'accepted', evidence: ['docs/中文 空格/证据(1).md'] },
    items: [{
      id: 'SAFE',
      point: '# [click](https://example.invalid) | <img src=x>',
      before: '`before` <b>raw</b>',
      after: '![injected](https://example.invalid/x.png)',
      evidence: ['docs/中文 空格/证据(1).md'],
      limitations: ['<table>|x|</table>'],
    }],
  });
  const markdown = createImprovementPreview(input).markdown;
  assert.doesNotMatch(markdown, /<script>|<img|<b>|<table>/);
  assert.doesNotMatch(markdown, /https:\/\/example\.invalid/);
  assert.match(markdown, /docs\/%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC\/%E8%AF%81%E6%8D%AE%281%29\.md/);
  assert.match(markdown, /&lt;script&gt;/);
});

test('rejects pending and rejected only after complete structural validation', () => {
  for (const status of ['pending', 'rejected']) {
    const input = fixture();
    input.acceptance.status = status;
    expectCode('NOT_ACCEPTED', () => createImprovementPreview(input));
  }
  const malformedPending = fixture();
  malformedPending.acceptance.status = 'pending';
  malformedPending.items[0].extra = true;
  expectCode('INVALID_ARGUMENT', () => createImprovementPreview(malformedPending));
});

test('enforces required scalar types, enums, IDs, and nonempty required arrays', () => {
  const cases = [];
  cases.push(fixture({ schemaVersion: 2 }));
  cases.push(fixture({ synthetic: 'true' }));
  cases.push(fixture({ changeType: 'code' }));
  cases.push(fixture({ taskId: 'T022\n' }));
  cases.push(fixture({ items: [] }));
  const noAcceptanceEvidence = fixture(); noAcceptanceEvidence.acceptance.evidence = []; cases.push(noAcceptanceEvidence);
  const unknownAcceptance = fixture(); unknownAcceptance.acceptance.status = 'unknown'; cases.push(unknownAcceptance);
  for (const input of cases) expectCode('INVALID_ARGUMENT', () => createImprovementPreview(input));
  assert.equal(createImprovementPreview(fixture({ changeType: 'documentation' })).input.changeType, 'documentation');
});

test('enforces base, item, screenshot, digest, and uniqueness bindings', () => {
  const cases = [];
  const sameCommit = fixture({ headCommit: '1111111111111111111111111111111111111111' });
  cases.push(sameCommit);
  cases.push(fixture({ baselineReason: 'Unexpected reason.' }));
  const missingBefore = fixture(); missingBefore.items[0].before = null; cases.push(missingBefore);
  const noBaseNoReason = fixture({ baseCommit: null, baselineReason: null }); noBaseNoReason.items.forEach((item) => { item.before = null; }); cases.push(noBaseNoReason);
  const noBaseBefore = fixture({ baseCommit: null, baselineReason: 'No base.' }); noBaseBefore.items[0].before = null; cases.push(noBaseBefore);
  const providedNoBase = fixture({ baseCommit: null, baselineReason: 'No base.', screenshots: { status: 'provided', reason: null, pairs: [makePair(0)] } }); providedNoBase.items.forEach((item) => { item.before = null; }); cases.push(providedNoBase);
  cases.push(fixture({ screenshots: { status: 'provided', reason: 'No reason allowed.', pairs: [makePair(0)] } }));
  cases.push(fixture({ screenshots: { status: 'provided', reason: null, pairs: [] } }));
  cases.push(fixture({ screenshots: { status: 'missing', reason: null, pairs: [] } }));
  cases.push(fixture({ screenshots: { status: 'missing', reason: 'Missing.', pairs: [makePair(0)] } }));
  const wrongCommit = makePair(0); wrongCommit.after.commit = '3333333333333333333333333333333333333333'; cases.push(fixture({ screenshots: { status: 'provided', reason: null, pairs: [wrongCommit] } }));
  const duplicatePath = makePair(0); duplicatePath.after.path = duplicatePath.before.path; cases.push(fixture({ screenshots: { status: 'provided', reason: null, pairs: [duplicatePath] } }));
  const duplicateItem = fixture(); duplicateItem.items[1].id = duplicateItem.items[0].id; cases.push(duplicateItem);
  const duplicatePair = makePair(1); duplicatePair.id = 'PAIR-0'; cases.push(fixture({ screenshots: { status: 'provided', reason: null, pairs: [makePair(0), duplicatePair] } }));
  const uppercase = fixture({ headCommit: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }); cases.push(uppercase);
  const shortHash = fixture(); shortHash.items[0].id = 'bad id'; cases.push(shortHash);
  for (const input of cases) expectCode('INVALID_ARGUMENT', () => createImprovementPreview(input));
});

test('enforces closed ordinary records and data properties', () => {
  const extra = fixture(); extra.extra = true;
  const hidden = fixture(); Object.defineProperty(hidden, 'hidden', { value: true, enumerable: false });
  const symbol = fixture(); symbol[Symbol('x')] = true;
  const accessor = fixture(); Object.defineProperty(accessor, 'title', { enumerable: true, get() { return 'title'; } });
  const exotic = fixture(); Object.setPrototypeOf(exotic, new Date());
  for (const input of [extra, hidden, symbol, accessor, exotic, new Map()]) {
    expectCode('INVALID_ARGUMENT', () => createImprovementPreview(input));
  }
  const nullPrototype = Object.assign(Object.create(null), fixture());
  assert.equal(createImprovementPreview(nullPrototype).version, 1);
});

test('enforces standard dense arrays without accessors, symbols, hidden, or extra properties', () => {
  const inputs = [];
  const hole = fixture(); delete hole.items[0]; inputs.push(hole);
  const extra = fixture(); extra.items.extra = true; inputs.push(extra);
  const hidden = fixture(); Object.defineProperty(hidden.items, 'hidden', { value: true }); inputs.push(hidden);
  const symbol = fixture(); symbol.items[Symbol('x')] = true; inputs.push(symbol);
  const accessor = fixture(); Object.defineProperty(accessor.items, '0', { enumerable: true, get() { return fixture().items[0]; } }); inputs.push(accessor);
  const prototype = fixture(); Object.setPrototypeOf(prototype.items, null); inputs.push(prototype);
  for (const input of inputs) expectCode('INVALID_ARGUMENT', () => createImprovementPreview(input));
});

test('rejects deep malformed values with INVALID_ARGUMENT instead of native stack overflow', () => {
  let deep = {};
  for (let index = 0; index < 12000; index += 1) deep = { child: deep };
  const input = fixture({ title: deep });
  expectCode('INVALID_ARGUMENT', () => createImprovementPreview(input));
});

test('enforces text trimming, exact forbidden controls, line separators, surrogate validity, and field limits', () => {
  const values = ['', ' leading', 'trailing ', 'line\nfeed', `line\u2028separator`, '\ud800'];
  for (const title of values) expectCode('INVALID_ARGUMENT', () => createImprovementPreview(fixture({ title })));
  assert.equal(createImprovementPreview(fixture({ title: 'C1\u0085text remains permitted by the exact text rule' })).version, 1);
  assert.equal(createImprovementPreview(fixture({ title: '😀'.repeat(100) })).version, 1);
  expectCode('INVALID_ARGUMENT', () => createImprovementPreview(fixture({ title: '😀'.repeat(101) })));
  const longAfter = fixture(); longAfter.items[0].after = 'x'.repeat(2001);
  expectCode('INVALID_ARGUMENT', () => createImprovementPreview(longAfter));
});

test('enforces the 60000 UTF-16 total at the exact boundary', () => {
  const input = fixture({ items: makeItems(50) });
  let deficit = 60000 - sumStrings(input);
  for (const item of input.items) {
    for (const field of ['before', 'after']) {
      const capacity = 2000 - item[field].length;
      const addition = Math.min(capacity, deficit);
      item[field] += 'x'.repeat(addition);
      deficit -= addition;
    }
  }
  assert.equal(deficit, 0);
  assert.equal(sumStrings(input), 60000);
  assert.equal(createImprovementPreview(input).version, 1);
  input.items[0].limitations.push('x');
  expectCode('INVALID_ARGUMENT', () => createImprovementPreview(input));
});

test('enforces collection limits while accepting exact maxima', () => {
  const maximum = fixture({ items: makeItems(50) });
  maximum.acceptance.evidence = Array.from({ length: 8 }, (_, index) => `docs/evidence-${index}.md`);
  maximum.items[0].limitations = Array.from({ length: 8 }, (_, index) => `Limit ${index}`);
  maximum.screenshots = { status: 'provided', reason: null, pairs: Array.from({ length: 8 }, (_, index) => makePair(index)) };
  assert.equal(createImprovementPreview(maximum).input.items.length, 50);

  const tooManyItems = fixture({ items: makeItems(51) });
  const tooMuchEvidence = fixture(); tooMuchEvidence.acceptance.evidence = Array.from({ length: 9 }, (_, index) => `docs/evidence-${index}.md`);
  const tooManyLimitations = fixture(); tooManyLimitations.items[0].limitations = Array.from({ length: 9 }, (_, index) => `Limit ${index}`);
  const tooManyPairs = fixture({ screenshots: { status: 'provided', reason: null, pairs: Array.from({ length: 9 }, (_, index) => makePair(index)) } });
  for (const input of [tooManyItems, tooMuchEvidence, tooManyLimitations, tooManyPairs]) {
    expectCode('INVALID_ARGUMENT', () => createImprovementPreview(input));
  }
});

test('accepts only canonical public and image reference paths and rejects duplicate evidence', () => {
  const allowed = ['README.md', 'SKILL.md', 'docs/a.md', 'docs/中文 空格/a.md', 'test/a.js'];
  for (const reference of allowed) {
    const input = fixture(); input.acceptance.evidence = [reference];
    assert.equal(createImprovementPreview(input).version, 1);
  }
  const rejected = [
    '/docs/a.md', 'docs\\a.md', 'C:/docs/a.md', 'docs/a%20b.md', 'docs/a.md?q=1', 'docs/a.md#x',
    'docs//a.md', 'docs/./a.md', 'docs/../a.md', 'docs/.hidden/a.md', 'docs/a.txt', 'src/a.js',
    'README.md/x', ' docs/a.md', 'docs/a.md ', `docs/a\u007fb.md`,
  ];
  for (const reference of rejected) {
    const input = fixture(); input.acceptance.evidence = [reference];
    expectCode('INVALID_ARGUMENT', () => createImprovementPreview(input));
  }
  const exactPublic = `docs/${'a'.repeat(292)}.md`;
  assert.equal(exactPublic.length, 300);
  const exactInput = fixture(); exactInput.acceptance.evidence = [exactPublic];
  assert.equal(createImprovementPreview(exactInput).version, 1);
  const longPublic = fixture(); longPublic.acceptance.evidence = [`docs/${'a'.repeat(293)}.md`];
  expectCode('INVALID_ARGUMENT', () => createImprovementPreview(longPublic));

  const duplicate = fixture(); duplicate.acceptance.evidence = ['docs/a.md', 'docs/a.md'];
  expectCode('INVALID_ARGUMENT', () => createImprovementPreview(duplicate));
  const badImage = makePair(0); badImage.before.path = 'docs/not-images/a.png';
  expectCode('INVALID_ARGUMENT', () => createImprovementPreview(fixture({ screenshots: { status: 'provided', reason: null, pairs: [badImage] } })));
  const longImage = makePair(0); longImage.before.path = `docs/images/${'a'.repeat(301)}.png`;
  assert.equal(createImprovementPreview(fixture({ screenshots: { status: 'provided', reason: null, pairs: [longImage] } })).version, 1);
});

test('CLI help is standalone and does not read input', () => {
  const result = runCli(['--help']);
  assert.equal(result.status, 0);
  assert.equal(result.stderr.length, 0);
  assert.match(result.stdout.toString('utf8'), /^Usage:\n/);
  const combined = runCli(['--help', '--input', path.join(TEST_ROOT, 'absent.json')]);
  assert.equal(parseCliError(combined).code, 'INVALID_ARGUMENT');
});

test('CLI emits Markdown and JSON with a newline and never modifies input', () => {
  const inputPath = writeJson('valid.json', fixture());
  const before = readFileSync(inputPath);
  const markdown = runCli(['--input', inputPath, '--format', 'markdown']);
  assert.equal(markdown.status, 0);
  assert.equal(markdown.stderr.length, 0);
  assert.match(markdown.stdout.toString('utf8'), /^# Improvement preview:/);
  assert.equal(markdown.stdout.at(-1), 0x0a);
  const json = runCli(['--format', 'json', '--input', inputPath]);
  assert.equal(json.status, 0);
  assert.equal(json.stderr.length, 0);
  const parsed = JSON.parse(json.stdout.toString('utf8'));
  assert.equal(parsed.contract, 'pm.improvement-preview');
  assert.equal(json.stdout.at(-1), 0x0a);
  assert.deepEqual(readFileSync(inputPath), before);
});

test('CLI rejects missing, duplicate, extra, positional, relative, non-normalized, and bad format arguments', () => {
  const inputPath = writeJson('arguments.json', fixture());
  const badArguments = [
    [], ['--input', inputPath], ['--format', 'json'],
    ['--input', inputPath, '--input', inputPath, '--format', 'json'],
    ['--input', inputPath, '--format', 'json', '--format', 'markdown'],
    ['--input', inputPath, '--format', 'json', 'extra', 'value'],
    ['positional', inputPath, '--format', 'json'],
    ['--input', 'relative.json', '--format', 'json'],
    ['--input', `${TEST_ROOT}/../${path.basename(TEST_ROOT)}/arguments.json`, '--format', 'json'],
    ['--input', inputPath, '--format', 'yaml'],
  ];
  for (const args of badArguments) assert.equal(parseCliError(runCli(args)).code, 'INVALID_ARGUMENT');
});

test('CLI maps malformed JSON, BOM, fatal UTF-8, pending acceptance, and oversize input to safe errors', () => {
  const malformed = path.join(TEST_ROOT, 'malformed.json'); writeFileSync(malformed, '{');
  const bom = path.join(TEST_ROOT, 'bom.json'); writeFileSync(bom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}')]));
  const utf8 = path.join(TEST_ROOT, 'utf8.json'); writeFileSync(utf8, Buffer.from([0xc3, 0x28]));
  const pendingValue = fixture(); pendingValue.acceptance.status = 'pending';
  const pending = writeJson('pending.json', pendingValue);
  const oversize = path.join(TEST_ROOT, 'oversize.json'); writeFileSync(oversize, Buffer.alloc(262145, 0x20));
  for (const filePath of [malformed, bom, utf8, oversize]) {
    const error = parseCliError(runCli(['--input', filePath, '--format', 'json']));
    assert.equal(error.code, 'INVALID_ARGUMENT');
    assert.doesNotMatch(error.message, new RegExp(path.basename(filePath)));
  }
  assert.equal(parseCliError(runCli(['--input', pending, '--format', 'json'])).code, 'NOT_ACCEPTED');
});

test('CLI accepts an exact 262144-byte valid file and rejects terminal symlinks, hard links, directories, and missing files', () => {
  const text = JSON.stringify(fixture());
  const exactPath = path.join(TEST_ROOT, 'exact-size.json');
  writeFileSync(exactPath, `${text}${' '.repeat(262144 - Buffer.byteLength(text))}`);
  assert.equal(readFileSync(exactPath).length, 262144);
  assert.equal(runCli(['--input', exactPath, '--format', 'json']).status, 0);

  const target = writeJson('link-target.json', fixture());
  const symlink = path.join(TEST_ROOT, 'terminal-symlink.json'); symlinkSync(target, symlink);
  const hardlink = path.join(TEST_ROOT, 'hard-link.json'); linkSync(target, hardlink);
  for (const filePath of [symlink, hardlink, TEST_ROOT]) {
    assert.equal(parseCliError(runCli(['--input', filePath, '--format', 'json'])).code, 'INVALID_ARGUMENT');
  }
  const missing = path.join(TEST_ROOT, 'missing.json');
  const missingError = parseCliError(runCli(['--input', missing, '--format', 'json']));
  assert.equal(missingError.code, 'IO_ERROR');
  assert.doesNotMatch(missingError.message, /missing\.json|improvement-preview-test/);
});

test('CLI stderr is one JSON line, stdout stays empty on failure, and raw child receipts are indexed', () => {
  const invalid = writeJson('invalid-content.json', { secret: 'DO_NOT_ECHO_THIS_VALUE' });
  const result = runCli(['--input', invalid, '--format', 'markdown']);
  const error = parseCliError(result);
  assert.equal(error.code, 'INVALID_ARGUMENT');
  assert.doesNotMatch(result.stderr.toString('utf8'), /DO_NOT_ECHO_THIS_VALUE|invalid-content\.json/);
  const index = JSON.parse(readFileSync(path.join(RECEIPT_ROOT, 'INDEX.json'), 'utf8'));
  assert.ok(index.receipts.length >= 1);
  const receipt = JSON.parse(readFileSync(result.receiptPath, 'utf8'));
  assert.equal(receipt.binary, process.execPath);
  assert.equal(receipt.version.node, process.version);
  assert.equal(receipt.stdout.bytes, 0);
  assert.equal(receipt.stderr.sha256, sha256(result.stderr));
});

test.after(() => {
  writeFileSync(path.join(RECEIPT_ROOT, 'DISCOVERY.json'), `${JSON.stringify({
    receiptRoot: RECEIPT_ROOT,
    index: path.join(RECEIPT_ROOT, 'INDEX.json'),
    count: childReceipts.length,
  }, null, 2)}\n`);
  chmodSync(RECEIPT_ROOT, 0o755);
});

after(() => rmSync(TEST_ROOT, { recursive: true, force: true }));
