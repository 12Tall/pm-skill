import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createImprovementPreview } from '../src/improvement-preview.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'improvement-preview.js');
const EXAMPLE = path.join(ROOT, 'examples', 'improvement-preview.json');
const RUN_ROOT = mkdtempSync(path.join(os.tmpdir(), 'improvement-preview-independent-'));
const RECEIPT_ROOT = path.join(RUN_ROOT, 'cli-receipts');
try {
  mkdirSync(RECEIPT_ROOT);
} catch (error) {
  // The after() hook below is not registered yet; do not leak RUN_ROOT.
  rmSync(RUN_ROOT, { recursive: true, force: true });
  throw error;
}
const receipts = [];
let childNumber = 0;

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeNew(filePath, data) {
  writeFileSync(filePath, data, { flag: 'wx' });
}

function childEnvironment() {
  const environment = { ...process.env };
  delete environment.NODE_OPTIONS;
  delete environment.NODE_NO_WARNINGS;
  delete environment.NODE_REDIRECT_WARNINGS;
  delete environment.NODE_PENDING_DEPRECATION;
  return environment;
}

function runCli(argv, { cwd = ROOT, timeoutMs = 10000 } = {}) {
  childNumber += 1;
  const id = `child-${String(childNumber).padStart(3, '0')}`;
  const started = process.hrtime.bigint();
  const result = spawnSync(process.execPath, [CLI, ...argv], {
    cwd,
    env: childEnvironment(),
    encoding: null,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
  const stdout = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0);
  const stderr = Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.alloc(0);
  const stdoutPath = path.join(RECEIPT_ROOT, `${id}.stdout.bin`);
  const stderrPath = path.join(RECEIPT_ROOT, `${id}.stderr.bin`);
  const receiptPath = path.join(RECEIPT_ROOT, `${id}.json`);
  writeNew(stdoutPath, stdout);
  writeNew(stderrPath, stderr);
  const receipt = {
    id,
    binary: process.execPath,
    argv: [CLI, ...argv],
    cwd,
    version: process.version,
    timeoutMs,
    durationMs,
    exit: result.status,
    signal: result.signal,
    error: result.error ? {
      name: result.error.name,
      code: result.error.code ?? null,
      message: result.error.message,
    } : null,
    stdout: { path: stdoutPath, bytes: stdout.length, sha256: digest(stdout) },
    stderr: { path: stderrPath, bytes: stderr.length, sha256: digest(stderr) },
  };
  writeNew(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  receipts.push({ id, receiptPath });
  return { ...result, stdout, stderr, receiptPath };
}

function baseInput() {
  return {
    schemaVersion: 1,
    taskId: 'T022-ACCEPTANCE',
    title: 'Independent offline preview fixture',
    synthetic: true,
    changeType: 'functional',
    baseCommit: '0123456789abcdef0123456789abcdef01234567',
    headCommit: '89abcdef0123456789abcdef0123456789abcdef',
    baselineReason: null,
    acceptance: {
      status: 'accepted',
      evidence: ['test/improvement-preview-acceptance.test.js', 'docs/improvement-preview.md'],
    },
    items: [
      {
        id: 'Z-LAST',
        point: 'Render reviewed declarations',
        before: 'The synthetic comparison was absent.',
        after: 'The synthetic comparison is rendered offline.',
        evidence: ['test/improvement-preview-acceptance.test.js', 'docs/improvement-preview.md'],
        limitations: ['No referenced file is read.', 'Acceptance remains declaration-only.'],
      },
      {
        id: 'A-FIRST',
        point: 'Keep publication separate',
        before: 'A preview could be confused with publishing.',
        after: 'Publication is explicitly not run.',
        evidence: ['SKILL.md'],
        limitations: [],
      },
    ],
    screenshots: {
      status: 'not_applicable',
      reason: 'This fixture has no visual product change.',
      pairs: [],
    },
  };
}

function pair(id = 'PAIR-1') {
  const input = baseInput();
  return {
    id,
    caption: 'Two independently described synthetic contexts',
    before: {
      path: 'docs/images/之前 场景.png',
      commit: input.baseCommit,
      sha256: 'a'.repeat(64),
      context: 'Before side context only',
    },
    after: {
      path: 'docs/images/之后 场景.webp',
      commit: input.headCommit,
      sha256: 'b'.repeat(64),
      context: 'After side context differs',
    },
  };
}

function clone(value) {
  return structuredClone(value);
}

function expectCode(code, operation) {
  assert.throws(operation, (error) => error?.code === code);
}

function writeJson(name, value) {
  const filePath = path.join(RUN_ROOT, name);
  writeNew(filePath, `${JSON.stringify(value)}\n`);
  return filePath;
}

function cliFailure(result, code) {
  assert.equal(result.status, 1);
  assert.equal(result.signal, null);
  assert.equal(result.stdout.length, 0);
  const line = result.stderr.toString('utf8');
  assert.match(line, /^\{"error":\{"code":"(?:INVALID_ARGUMENT|NOT_ACCEPTED|IO_ERROR)","message":"[^\n]+"\}\}\n$/);
  const parsed = JSON.parse(line);
  assert.equal(parsed.error.code, code);
  assert.doesNotMatch(line, /\n.+\n/s);
  return parsed.error;
}

function countStrings(value) {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.reduce((sum, entry) => sum + countStrings(entry), 0);
  if (value && typeof value === 'object') {
    return Reflect.ownKeys(value).reduce((sum, key) => sum + countStrings(value[key]), 0);
  }
  return 0;
}

function nullRecord(record) {
  const result = Object.create(null);
  for (const [key, value] of Object.entries(record)) {
    if (Array.isArray(value)) result[key] = value.map((entry) => entry && typeof entry === 'object' ? nullRecord(entry) : entry);
    else if (value && typeof value === 'object') result[key] = nullRecord(value);
    else result[key] = value;
  }
  return result;
}

test('returns the exact offline declaration envelope and does not share mutable references', () => {
  const input = baseInput();
  const original = clone(input);
  const result = createImprovementPreview(input);
  assert.deepEqual(Object.keys(result), ['contract', 'version', 'input', 'verification', 'publication', 'markdown']);
  assert.equal(result.contract, 'pm.improvement-preview');
  assert.equal(result.version, 1);
  assert.deepEqual(result.verification, {
    acceptance: 'declared_only',
    commits: 'not_checked',
    evidence: 'not_read',
    screenshots: 'not_read',
  });
  assert.deepEqual(result.publication, { status: 'not_run', reason: 'offline_preview_only' });
  assert.deepEqual(input, original);
  input.items[0].after = 'mutated input';
  assert.notEqual(result.input.items[1].after, 'mutated input');
  result.input.acceptance.evidence.push('README.md');
  assert.equal(input.acceptance.evidence.length, 2);
  assert.match(result.markdown, /not packaged, uploaded, or published/i);
});

test('canonicalization is deterministic under object and collection permutations using UTF-16 ordering', () => {
  const first = baseInput();
  first.items.push({
    id: 'a-LOWER', point: 'Raw UTF-16 order', before: 'Before', after: 'After', evidence: ['README.md'], limitations: ['second', 'first'],
  });
  const second = {
    screenshots: { pairs: [], reason: first.screenshots.reason, status: first.screenshots.status },
    items: [...first.items].reverse().map((item) => ({
      limitations: [...item.limitations],
      evidence: [...item.evidence].reverse(),
      after: item.after,
      before: item.before,
      point: item.point,
      id: item.id,
    })),
    acceptance: { evidence: [...first.acceptance.evidence].reverse(), status: 'accepted' },
    baselineReason: null,
    headCommit: first.headCommit,
    baseCommit: first.baseCommit,
    changeType: first.changeType,
    synthetic: true,
    title: first.title,
    taskId: first.taskId,
    schemaVersion: 1,
  };
  const left = createImprovementPreview(first);
  const right = createImprovementPreview(second);
  assert.deepEqual(left, right);
  assert.deepEqual(left.input.items.map(({ id }) => id), ['A-FIRST', 'Z-LAST', 'a-LOWER']);
  assert.deepEqual(left.input.items[2].limitations, ['second', 'first']);
});

test('supports exact no-baseline and all screenshot-state contracts without claiming verification', () => {
  const missing = baseInput();
  missing.baseCommit = null;
  missing.baselineReason = 'No reviewed baseline commit exists.';
  missing.items.forEach((item) => { item.before = null; });
  missing.screenshots = { status: 'missing', reason: 'Applicable synthetic screenshots were not supplied.', pairs: [] };
  const missingResult = createImprovementPreview(missing);
  assert.match(missingResult.markdown, /Base commit:\*\* unavailable/);
  assert.match(missingResult.markdown, /Unavailable because no base was supplied/);
  assert.match(missingResult.markdown, /Applicable synthetic screenshots were not supplied/);

  const provided = baseInput();
  provided.screenshots = { status: 'provided', reason: null, pairs: [pair()] };
  const providedResult = createImprovementPreview(provided);
  assert.match(providedResult.markdown, /Before side context only/);
  assert.match(providedResult.markdown, /After side context differs/);
  assert.match(providedResult.markdown, /not checked/i);
  assert.match(providedResult.markdown, /%E4%B9%8B%E5%89%8D%20%E5%9C%BA%E6%99%AF\.png/);
});

test('escapes Markdown and raw HTML while allowing only product-constructed encoded reference links', () => {
  const input = baseInput();
  input.title = '<h1>bad</h1> [x](https://attacker.invalid)';
  input.acceptance.evidence = ['docs/中文 空格/证据(一).md'];
  input.items = [{
    id: 'SAFE',
    point: '# heading | table',
    before: '<script>alert(1)</script>',
    after: '![image](https://attacker.invalid/a.png)',
    evidence: ['docs/中文 空格/证据(一).md'],
    limitations: ['<img src=x onerror=alert(1)>'],
  }];
  const markdown = createImprovementPreview(input).markdown;
  assert.doesNotMatch(markdown, /<h1>|<script>|<img|https:\/\/attacker\.invalid/);
  assert.match(markdown, /&lt;h1&gt;/);
  assert.match(markdown, /docs\/%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC\/%E8%AF%81%E6%8D%AE%28%E4%B8%80%29\.md/);
});

test('accepts null-prototype records but rejects exotic, hidden, symbolic, accessor, and extra structure', () => {
  assert.equal(createImprovementPreview(nullRecord(baseInput())).version, 1);

  const extra = baseInput();
  extra.items[0].extra = 1;
  const hidden = baseInput();
  Object.defineProperty(hidden.acceptance, 'hidden', { value: 1 });
  const symbolic = baseInput();
  symbolic.screenshots[Symbol('x')] = 1;
  let getterCalls = 0;
  const accessor = baseInput();
  Object.defineProperty(accessor, 'title', { enumerable: true, get() { getterCalls += 1; return 'never'; } });
  const exotic = baseInput();
  Object.setPrototypeOf(exotic.items[0], new Date());
  for (const value of [extra, hidden, symbolic, accessor, exotic]) {
    expectCode('INVALID_ARGUMENT', () => createImprovementPreview(value));
  }
  assert.equal(getterCalls, 0);
});

test('rejects sparse or decorated arrays and duplicate IDs, evidence, or image paths', () => {
  const hole = baseInput();
  delete hole.items[0];
  const decorated = baseInput();
  decorated.items.note = true;
  const accessor = baseInput();
  Object.defineProperty(accessor.items, '0', { enumerable: true, get() { return baseInput().items[0]; } });
  const duplicateId = baseInput();
  duplicateId.items[1].id = duplicateId.items[0].id;
  const duplicateEvidence = baseInput();
  duplicateEvidence.acceptance.evidence = ['README.md', 'README.md'];
  const duplicateImage = baseInput();
  const imagePair = pair();
  imagePair.after.path = imagePair.before.path;
  duplicateImage.screenshots = { status: 'provided', reason: null, pairs: [imagePair] };
  for (const value of [hole, decorated, accessor, duplicateId, duplicateEvidence, duplicateImage]) {
    expectCode('INVALID_ARGUMENT', () => createImprovementPreview(value));
  }
});

test('enforces baseline and screenshot commit bindings in both directions', () => {
  const invalid = [];
  const same = baseInput(); same.headCommit = same.baseCommit; invalid.push(same);
  const reasonWithBase = baseInput(); reasonWithBase.baselineReason = 'not allowed'; invalid.push(reasonWithBase);
  const nullBefore = baseInput(); nullBefore.items[0].before = null; invalid.push(nullBefore);
  const noReason = baseInput(); noReason.baseCommit = null; noReason.items.forEach((item) => { item.before = null; }); invalid.push(noReason);
  const noBaseText = baseInput(); noBaseText.baseCommit = null; noBaseText.baselineReason = 'No base'; noBaseText.items[0].before = null; invalid.push(noBaseText);
  const providedNoBase = baseInput(); providedNoBase.baseCommit = null; providedNoBase.baselineReason = 'No base'; providedNoBase.items.forEach((item) => { item.before = null; }); providedNoBase.screenshots = { status: 'provided', reason: null, pairs: [pair()] }; invalid.push(providedNoBase);
  const wrongCommit = baseInput(); const wrongPair = pair(); wrongPair.before.commit = wrongCommit.headCommit; wrongCommit.screenshots = { status: 'provided', reason: null, pairs: [wrongPair] }; invalid.push(wrongCommit);
  const reasonProvided = baseInput(); reasonProvided.screenshots = { status: 'provided', reason: 'forbidden', pairs: [pair()] }; invalid.push(reasonProvided);
  const pairOnMissing = baseInput(); pairOnMissing.screenshots = { status: 'missing', reason: 'missing', pairs: [pair()] }; invalid.push(pairOnMissing);
  for (const value of invalid) expectCode('INVALID_ARGUMENT', () => createImprovementPreview(value));
});

test('enforces exact text, identifier, digest, and per-field boundaries', () => {
  const exact = baseInput();
  exact.taskId = `A${'b'.repeat(79)}`;
  exact.title = '😀'.repeat(100);
  exact.items[0].point = 'p'.repeat(200);
  exact.items[0].before = 'b'.repeat(2000);
  exact.items[0].after = 'a'.repeat(2000);
  exact.items[0].limitations = ['l'.repeat(500)];
  exact.screenshots = { status: 'provided', reason: null, pairs: [pair(`P${'x'.repeat(79)}`)] };
  exact.screenshots.pairs[0].caption = 'c'.repeat(500);
  exact.screenshots.pairs[0].before.context = 'd'.repeat(1000);
  exact.screenshots.pairs[0].after.context = 'e'.repeat(1000);
  assert.equal(createImprovementPreview(exact).version, 1);

  const badValues = ['', ' leading', 'trailing ', 'x\nq', `x\u007fq`, `x\u2028q`, '\ud800'];
  for (const title of badValues) {
    const input = baseInput(); input.title = title;
    expectCode('INVALID_ARGUMENT', () => createImprovementPreview(input));
  }
  const tooLongId = baseInput(); tooLongId.taskId = `A${'b'.repeat(80)}`;
  const uppercaseSha = baseInput(); uppercaseSha.headCommit = 'A'.repeat(40);
  const trailingSha = baseInput(); trailingSha.headCommit = `${'a'.repeat(40)}\n`;
  const tooLongTitle = baseInput(); tooLongTitle.title = '😀'.repeat(101);
  for (const value of [tooLongId, uppercaseSha, trailingSha, tooLongTitle]) {
    expectCode('INVALID_ARGUMENT', () => createImprovementPreview(value));
  }
});

test('accepts exactly 60000 UTF-16 string units and rejects 60001', () => {
  const input = baseInput();
  input.items = Array.from({ length: 30 }, (_, index) => ({
    id: `I${String(index).padStart(2, '0')}`,
    point: `Point ${index}`,
    before: `Before ${index}`,
    after: `After ${index}`,
    evidence: ['docs/improvement-preview.md'],
    limitations: [],
  }));
  let remaining = 60000 - countStrings(input);
  for (const item of input.items) {
    for (const field of ['before', 'after']) {
      const room = 2000 - item[field].length;
      const amount = Math.min(room, remaining);
      item[field] += 'x'.repeat(amount);
      remaining -= amount;
    }
  }
  assert.equal(remaining, 0);
  assert.equal(countStrings(input), 60000);
  assert.equal(createImprovementPreview(input).version, 1);
  input.items[0].limitations.push('x');
  expectCode('INVALID_ARGUMENT', () => createImprovementPreview(input));
});

test('accepts exact collection maxima and rejects one over each limit', () => {
  const maximum = baseInput();
  maximum.items = Array.from({ length: 50 }, (_, index) => ({
    id: `I${String(index).padStart(2, '0')}`,
    point: 'Point', before: 'Before', after: 'After',
    evidence: Array.from({ length: 8 }, (__, evidenceIndex) => `docs/e-${evidenceIndex}.md`),
    limitations: index === 0 ? Array.from({ length: 8 }, (__, limitationIndex) => `Limit ${limitationIndex}`) : [],
  }));
  maximum.acceptance.evidence = Array.from({ length: 8 }, (_, index) => `test/e-${index}.js`);
  maximum.screenshots = {
    status: 'provided', reason: null,
    pairs: Array.from({ length: 8 }, (_, index) => {
      const value = pair(`PAIR-${index}`);
      value.before.path = `docs/images/before-${index}.png`;
      value.after.path = `docs/images/after-${index}.jpg`;
      return value;
    }),
  };
  assert.equal(createImprovementPreview(maximum).input.items.length, 50);

  const tooManyItems = baseInput(); tooManyItems.items = [...maximum.items, clone(maximum.items[0])]; tooManyItems.items[50].id = 'I50';
  const tooManyEvidence = baseInput(); tooManyEvidence.acceptance.evidence = Array.from({ length: 9 }, (_, index) => `docs/e-${index}.md`);
  const tooManyLimits = baseInput(); tooManyLimits.items[0].limitations = Array.from({ length: 9 }, (_, index) => `Limit ${index}`);
  const tooManyPairs = clone(maximum); tooManyPairs.screenshots.pairs.push(pair('PAIR-8'));
  for (const value of [tooManyItems, tooManyEvidence, tooManyLimits, tooManyPairs]) {
    expectCode('INVALID_ARGUMENT', () => createImprovementPreview(value));
  }
});

test('allows only canonical public and image references, including exact public length 300', () => {
  for (const reference of ['README.md', 'SKILL.md', 'docs/a.md', 'docs/中文 空格/a.md', 'test/a.js']) {
    const input = baseInput(); input.acceptance.evidence = [reference];
    assert.equal(createImprovementPreview(input).version, 1);
  }
  const exact = `docs/${'x'.repeat(292)}.md`;
  assert.equal(exact.length, 300);
  const exactInput = baseInput(); exactInput.acceptance.evidence = [exact];
  assert.equal(createImprovementPreview(exactInput).version, 1);

  const attacks = [
    '/docs/a.md', 'docs\\a.md', 'C:/docs/a.md', 'docs/a%20b.md', 'docs/a.md?q', 'docs/a.md#x',
    'docs//a.md', 'docs/./a.md', 'docs/../a.md', 'docs/.private/a.md', 'docs/a.txt', 'src/a.js',
    'README.md/child', ' docs/a.md', 'docs/a.md ', `docs/a\u0000.md`, `docs/${'x'.repeat(293)}.md`,
  ];
  for (const reference of attacks) {
    const input = baseInput(); input.acceptance.evidence = [reference];
    expectCode('INVALID_ARGUMENT', () => createImprovementPreview(input));
  }
  const badImage = baseInput(); const badPair = pair(); badPair.before.path = 'docs/other/a.png'; badImage.screenshots = { status: 'provided', reason: null, pairs: [badPair] };
  expectCode('INVALID_ARGUMENT', () => createImprovementPreview(badImage));
});

test('validates the entire closed value before returning NOT_ACCEPTED and controls deep malformed input', () => {
  for (const status of ['pending', 'rejected']) {
    const input = baseInput(); input.acceptance.status = status;
    expectCode('NOT_ACCEPTED', () => createImprovementPreview(input));
  }
  const malformed = baseInput(); malformed.acceptance.status = 'pending'; malformed.items[0].unexpected = true;
  expectCode('INVALID_ARGUMENT', () => createImprovementPreview(malformed));
  let deep = {};
  for (let index = 0; index < 12000; index += 1) deep = { child: deep };
  const deepInput = baseInput(); deepInput.items[0].after = deep;
  expectCode('INVALID_ARGUMENT', () => createImprovementPreview(deepInput));
});

test('CLI help is standalone and the actual synthetic example renders matching Markdown and JSON', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.equal(help.signal, null);
  assert.equal(help.stderr.length, 0);
  assert.match(help.stdout.toString('utf8'), /^Usage:\n/);

  const markdown = runCli(['--input', EXAMPLE, '--format', 'markdown']);
  const json = runCli(['--format', 'json', '--input', EXAMPLE]);
  assert.equal(markdown.status, 0);
  assert.equal(json.status, 0);
  assert.equal(markdown.stderr.length, 0);
  assert.equal(json.stderr.length, 0);
  assert.equal(markdown.stdout.at(-1), 0x0a);
  assert.equal(json.stdout.at(-1), 0x0a);
  const parsed = JSON.parse(json.stdout.toString('utf8'));
  assert.equal(parsed.contract, 'pm.improvement-preview');
  assert.equal(parsed.input.synthetic, true);
  assert.equal(markdown.stdout.toString('utf8'), `${parsed.markdown}${parsed.markdown.endsWith('\n') ? '' : '\n'}`);
});

test('CLI rejects argument ambiguity and never discovers stdin or cwd input', () => {
  const filePath = writeJson('arguments.json', baseInput());
  const cases = [
    [], ['--input', filePath], ['--format', 'json'], ['--help', '--format', 'json'],
    ['--input', filePath, '--input', filePath, '--format', 'json'],
    ['--input', filePath, '--format', 'json', '--format', 'markdown'],
    ['--input', filePath, '--format', 'json', 'extra'],
    ['positional', '--input', filePath, '--format', 'json'],
    ['--input', 'arguments.json', '--format', 'json'],
    ['--input', `${RUN_ROOT}/../${path.basename(RUN_ROOT)}/arguments.json`, '--format', 'json'],
    ['--input', filePath, '--format', 'yaml'],
  ];
  for (const argv of cases) cliFailure(runCli(argv, { cwd: RUN_ROOT }), 'INVALID_ARGUMENT');
});

test('CLI applies fatal UTF-8, BOM, JSON, acceptance, and exact file-size rules with safe errors', () => {
  const malformed = path.join(RUN_ROOT, 'malformed.json'); writeNew(malformed, '{"secret":"DO_NOT_REFLECT"');
  const bom = path.join(RUN_ROOT, 'bom.json'); writeNew(bom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}')]));
  const utf8 = path.join(RUN_ROOT, 'utf8.json'); writeNew(utf8, Buffer.from([0xc3, 0x28]));
  const pendingValue = baseInput(); pendingValue.acceptance.status = 'pending';
  const pending = writeJson('pending.json', pendingValue);
  const oversized = path.join(RUN_ROOT, 'oversized.json'); writeNew(oversized, Buffer.alloc(262145, 0x20));
  for (const filePath of [malformed, bom, utf8, oversized]) {
    const error = cliFailure(runCli(['--input', filePath, '--format', 'json']), 'INVALID_ARGUMENT');
    assert.doesNotMatch(error.message, /DO_NOT_REFLECT|malformed|bom|utf8|oversized|improvement-preview-independent/);
  }
  cliFailure(runCli(['--input', pending, '--format', 'json']), 'NOT_ACCEPTED');

  const compact = JSON.stringify(baseInput());
  const exact = path.join(RUN_ROOT, 'exact-262144.json');
  writeNew(exact, `${compact}${' '.repeat(262144 - Buffer.byteLength(compact))}`);
  assert.equal(statSync(exact).size, 262144);
  assert.equal(runCli(['--input', exact, '--format', 'json']).status, 0);
});

test('CLI rejects terminal links, directories, and missing files and does not modify valid input or write beside it', () => {
  const target = writeJson('stable-input.json', baseInput());
  const original = readFileSync(target);
  const beforeNames = new Set(readdirSync(RUN_ROOT));
  const success = runCli(['--input', target, '--format', 'markdown']);
  assert.equal(success.status, 0);
  assert.deepEqual(readFileSync(target), original);
  const afterNames = new Set(readdirSync(RUN_ROOT));
  assert.deepEqual(afterNames, beforeNames);

  const symlink = path.join(RUN_ROOT, 'terminal-link.json'); symlinkSync(target, symlink);
  const hardlink = path.join(RUN_ROOT, 'hard-link.json'); linkSync(target, hardlink);
  cliFailure(runCli(['--input', symlink, '--format', 'json']), 'INVALID_ARGUMENT');
  cliFailure(runCli(['--input', hardlink, '--format', 'json']), 'INVALID_ARGUMENT');
  cliFailure(runCli(['--input', RUN_ROOT, '--format', 'json']), 'INVALID_ARGUMENT');
  const missing = path.join(RUN_ROOT, 'absent-sensitive-name.json');
  const error = cliFailure(runCli(['--input', missing, '--format', 'json']), 'IO_ERROR');
  assert.doesNotMatch(error.message, /absent-sensitive-name|improvement-preview-independent/);
});

test.after(() => {
  const indexPath = path.join(RECEIPT_ROOT, 'INDEX.json');
  const discoveryPath = path.join(RECEIPT_ROOT, 'DISCOVERY.json');
  writeNew(indexPath, `${JSON.stringify({ receipts }, null, 2)}\n`);
  writeNew(discoveryPath, `${JSON.stringify({
    receiptRoot: RECEIPT_ROOT,
    index: indexPath,
    count: receipts.length,
  }, null, 2)}\n`);
});

after(() => rmSync(RUN_ROOT, { recursive: true, force: true }));
