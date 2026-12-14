import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const cli = join(root, 'scripts', 'ci-triage.js');
const workflowPath = join(root, '.github', 'workflows', 'ci-matrix.yml');

function tempCase(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-triage-acceptance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function baseline(entries = []) {
  return { version: 1, entries };
}

function runCli({ tap, baseline: baselineValue = baseline(), platform = 'linux', node = '22.13.0', markdown = false, json = true }, t) {
  const dir = tempCase(t);
  const tapPath = join(dir, 'tests.tap');
  const baselinePath = join(dir, 'baseline.json');
  const jsonPath = join(dir, 'triage.json');
  const markdownPath = join(dir, 'triage.md');
  writeFileSync(tapPath, tap);
  writeJson(baselinePath, baselineValue);
  const args = [cli, '--tap', tapPath, '--platform', platform, '--node', node, '--baseline', baselinePath];
  if (markdown) args.push('--markdown', markdownPath);
  if (json) args.push('--json', jsonPath);
  const result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
  return {
    ...result,
    dir,
    json: json ? JSON.parse(readFileSync(jsonPath, 'utf8')) : null,
    markdown: markdown ? readFileSync(markdownPath, 'utf8') : null,
  };
}

function completeTap(body, { tests = 1, pass = 0, fail = 1, skipped = 0 } = {}) {
  return `TAP version 13\n${body}\n1..${tests}\n# tests ${tests}\n# suites 0\n# pass ${pass}\n# fail ${fail}\n# skipped ${skipped}\n`;
}

const failure = ({ number = 1, name = 'rejects invalid input', location = 'file:///repo/test/example.test.js:17:9', code = 'ERR_ASSERTION', error = 'first failure' } = {}) => `not ok ${number} - ${name}\n  ---\n  location: '${location}'\n  error: '${error}'\n  message: 'second text must not replace the first'\n  code: '${code}'\n  ...`;

test('T1 parses only column-zero tests, YAML fields, first error/message, and SKIP', (t) => {
  const tap = completeTap([
    'ok 1 - passes',
    '    not ok 99 - nested failure must be ignored',
    '      ---',
    "      location: 'file:///repo/test/nested.test.js:1:1'",
    '      ...',
    failure({ number: 2 }),
    'ok 3 - unavailable # SKIP windows only',
  ].join('\n'), { tests: 3, pass: 1, fail: 1, skipped: 1 });
  const result = runCli({ tap }, t);
  assert.equal(result.status, 1);
  assert.deepEqual(result.json.counts, { tests: 3, pass: 1, fail: 1, skipped: 1 });
  assert.equal(result.json.new.length, 1);
  assert.equal(result.json.new[0].message, 'first failure');
  assert.equal(result.json.new[0].code, 'ERR_ASSERTION');
  assert.equal(result.json.new.some((item) => item.name.includes('nested')), false);
});

test('T2 normalizes locations and handles file-level failures', (t) => {
  const tap = completeTap([
    failure({ number: 1, name: 'case failure', location: 'file:///work/project/test/sub/example.test.js:23:4' }),
    failure({ number: 2, name: 'test/file-level.test.js', location: 'file:///work/project/test/file-level.test.js:1:1', error: 'suite failed' }),
  ].join('\n'), { tests: 2, fail: 2 });
  const result = runCli({ tap }, t);
  assert.equal(result.status, 1);
  assert.deepEqual(result.json.new.map(({ file, line, name }) => ({ file, line, name })), [
    { file: 'test/sub/example.test.js', line: 23, name: 'case failure' },
    { file: 'test/file-level.test.js', line: null, name: 'test/file-level.test.js' },
  ]);
});

test('T3 missing # tests is incomplete and exits 2', (t) => {
  const result = runCli({ tap: `TAP version 13\n${failure()}\n1..1\n# fail 1\n` }, t);
  assert.equal(result.status, 2);
  assert.equal(result.json.incomplete, true);
});

test('T4 baseline matching requires exact file/name plus platform and Node major', (t) => {
  const tap = completeTap(failure({ name: 'same name' }));
  const entries = [
    { file: 'test/example.test.js', name: 'same name', platforms: ['linux'], node: ['22', '26'], status: 'known', reason: 'exact match' },
    { file: 'test/example.test.js', name: 'same name ', platforms: ['linux'], node: '*', status: 'known', reason: 'name differs' },
    { file: 'test/example.test.js', name: 'same name', platforms: ['darwin'], node: '*', status: 'known', reason: 'platform differs' },
  ];
  const matched = runCli({ tap, baseline: baseline(entries), node: '22.13.0' }, t);
  assert.equal(matched.status, 0);
  assert.equal(matched.json.known.length, 1);
  assert.equal(matched.json.new.length, 0);

  const unmatched = runCli({ tap, baseline: baseline(entries), node: '24.1.0' }, t);
  assert.equal(unmatched.status, 1);
  assert.equal(unmatched.json.new.length, 1);
});

test('T5 classifies new, known, flaky, and stale', (t) => {
  const tap = completeTap([
    failure({ number: 1, name: 'known failure', location: 'file:///repo/test/known.test.js:5:2' }),
    failure({ number: 2, name: 'flaky failure', location: 'file:///repo/test/flaky.test.js:6:2' }),
    failure({ number: 3, name: 'new failure', location: 'file:///repo/test/new.test.js:7:2' }),
  ].join('\n'), { tests: 3, fail: 3 });
  const entries = [
    { file: 'test/known.test.js', name: 'known failure', platforms: ['linux'], node: '*', status: 'known', reason: 'known' },
    { file: 'test/flaky.test.js', name: 'flaky failure', platforms: ['linux'], node: '*', status: 'flaky', reason: 'flaky' },
    { file: 'test/stale.test.js', name: 'stale failure', platforms: ['linux'], node: ['22'], status: 'known', reason: 'did not fail' },
    { file: 'test/other-platform.test.js', name: 'other', platforms: ['darwin'], node: '*', status: 'known', reason: 'not applicable' },
  ];
  const result = runCli({ tap, baseline: baseline(entries) }, t);
  assert.deepEqual({
    new: result.json.new.map((item) => item.name),
    known: result.json.known.map((item) => item.name),
    flaky: result.json.flaky.map((item) => item.name),
    stale: result.json.stale.map((item) => item.name),
  }, {
    new: ['new failure'],
    known: ['known failure'],
    flaky: ['flaky failure'],
    stale: ['stale failure'],
  });
});

test('T6 exit codes are 1 for new, 2 for incomplete, otherwise 0', (t) => {
  const newResult = runCli({ tap: completeTap(failure()) }, t);
  assert.equal(newResult.status, 1);

  const incomplete = runCli({ tap: 'TAP version 13\nok 1 - pass\n1..1\n# pass 1\n' }, t);
  assert.equal(incomplete.status, 2);

  const knownEntry = { file: 'test/example.test.js', name: 'rejects invalid input', platforms: ['linux'], node: '*', status: 'known', reason: 'expected' };
  const known = runCli({ tap: completeTap(failure()), baseline: baseline([knownEntry]) }, t);
  assert.equal(known.status, 0);
});

test('T7 writes the JSON schema and bounded Markdown tables', (t) => {
  const longMessage = '界'.repeat(200);
  const tap = completeTap(failure({ error: longMessage }));
  const result = runCli({ tap, markdown: true, platform: 'darwin', node: '26.13.1' }, t);
  assert.deepEqual(Object.keys(result.json), ['platform', 'node', 'incomplete', 'counts', 'new', 'known', 'flaky', 'stale']);
  assert.equal(result.json.platform, 'darwin');
  assert.equal(result.json.node, '26.13.1');
  assert.match(result.markdown, /\|\s*platform\s*\|\s*node\s*\|\s*incomplete\s*\|[^\n]*\|/i);
  assert.match(result.markdown, /test\/example\.test\.js:17/);
  assert.match(result.markdown, /rejects invalid input/);
  assert.match(result.markdown, /ERR_ASSERTION/);
  assert.match(result.markdown, /new/i);
  assert.match(result.markdown, /known/i);
  assert.match(result.markdown, /flaky/i);
  assert.match(result.markdown, /stale/i);
  const messageCell = result.markdown.split('\n').find((line) => line.includes('ERR_ASSERTION'))?.split('|').at(-2).trim();
  assert.ok(messageCell && [...messageCell].length <= 160, 'new failure message cell must be at most 160 code points');
  for (const paragraph of result.markdown.split(/\n\s*\n/)) {
    if (!paragraph.trimStart().startsWith('|')) assert.ok([...paragraph.trim()].length <= 120, `paragraph exceeds 120 code points: ${paragraph}`);
  }
});

test('T8 argument errors use one-line JSON on stderr and exit 64', () => {
  const result = spawnSync(process.execPath, [cli, '--platform', 'linux'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 64);
  assert.equal(result.stdout, '');
  const lines = result.stderr.trimEnd().split('\n');
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]).error.code, 'INVALID_ARGUMENT');
  assert.equal(typeof JSON.parse(lines[0]).error.message, 'string');
});

test('Windows TAP decodes doubled backslashes and escaped hash in name and location', (t) => {
  const tap = completeTap(failure({
    name: String.raw`windows \\ path \# literal hash`,
    location: String.raw`C:\\work\\repo\\test\\windows-path.test.js:42:7`,
    error: 'windows failure',
  }));
  const result = runCli({ tap, platform: 'win32' }, t);
  assert.equal(result.status, 1);
  assert.equal(result.json.new[0].file, 'test/windows-path.test.js');
  assert.equal(result.json.new[0].line, 42);
  assert.equal(result.json.new[0].name, String.raw`windows \ path # literal hash`);
});

function workflow() {
  return readFileSync(workflowPath, 'utf8');
}

test('W1 dispatch input, permissions, no secrets, and SHA-pinned actions', () => {
  const text = workflow();
  assert.match(text, /^on:\s*\n\s+workflow_dispatch:/m);
  assert.match(text, /tier:\s*\n(?:\s+.*\n)*?\s+type:\s*choice\s*\n(?:\s+.*\n)*?\s+default:\s*standard\s*\n(?:\s+.*\n)*?\s+options:\s*\n\s+-\s+quick\s*\n\s+-\s+standard\s*\n\s+-\s+full/m);
  assert.match(text, /^permissions:\s*\{\}\s*$/m);
  assert.doesNotMatch(text, /\bsecrets\b/);
  assert.ok((text.match(/^\s+permissions:\s*\n\s+contents:\s*read\s*$/gm) ?? []).length >= 2);
  const uses = [...text.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)\s*$/gm)].map((match) => match[1]);
  assert.ok(uses.length > 0);
  for (const action of uses) assert.match(action, /^[^@]+@[0-9a-f]{40}$/i);
});

test('W2 plan job has tier matrices, advisory flags, runner, and timeout', () => {
  const text = workflow();
  assert.match(text, /plan:\s*\n[\s\S]*?runs-on:\s*ubuntu-24\.04[\s\S]*?timeout-minutes:\s*5/);
  assert.match(text, /quick[\s\S]*?ubuntu-24\.04[\s\S]*?26\.13\.1[\s\S]*?advisory["']?\s*:\s*false/i);
  for (const runner of ['ubuntu-24.04', 'windows-latest']) {
    for (const version of ['22.13.0', '26.13.1']) assert.match(text, new RegExp(`standard[\\s\\S]*?${runner.replace('.', '\\.') }[\\s\\S]*?${version.replaceAll('.', '\\.')}`));
  }
  // Parse each tier's matrix from its own case branch so one tier cannot satisfy another's check.
  const tierMatrix = (tier) => {
    const match = new RegExp(`^\\s*${tier}\\)\\s*\\n\\s*matrix='([^']*)'`, 'm').exec(text);
    assert.ok(match, `${tier} matrix is missing`);
    return JSON.parse(match[1]).include;
  };
  const standard = [
    { os: 'ubuntu-24.04', node: '22.13.0', advisory: false },
    { os: 'ubuntu-24.04', node: '26.13.1', advisory: false },
    { os: 'windows-latest', node: '22.13.0', advisory: false },
    { os: 'windows-latest', node: '26.13.1', advisory: false },
  ];
  const full = [
    ...standard,
    { os: 'macos-latest', node: '22.13.0', advisory: true },
    { os: 'macos-latest', node: '26.13.1', advisory: true },
  ];
  assert.deepEqual(tierMatrix('standard'), standard);
  assert.deepEqual(tierMatrix('full'), full);
  assert.match(text, /# macOS 默认临时目录经过 \/var → \/private\/var 符号链接，产品按设计拒绝；改用 RUNNER_TEMP。\n\s*if \[ "\$RUNNER_OS" = "macOS" \]; then export TMPDIR="\$RUNNER_TEMP\/"; fi/);
  assert.match(text, /windows-latest[^\n]*advisory["']?\s*:\s*false/i);
  assert.match(text, /ubuntu-24\.04[^\n]*advisory["']?\s*:\s*false/i);
});

test('W3 test job consumes plan matrix with advisory and timeout 30', () => {
  const text = workflow();
  assert.match(text, /fail-fast:\s*false/);
  assert.match(text, /matrix:\s*\$\{\{\s*fromJSON\(needs\.plan\.outputs\.matrix\)\s*\}\}/);
  assert.match(text, /continue-on-error:\s*\$\{\{\s*matrix\.advisory\s*\}\}/);
  assert.match(text, /timeout-minutes:\s*30/);
});

test('W4 suite command uses test-full with TAP copy and tolerated suite exit', () => {
  const text = workflow();
  assert.match(text, /mkdir -p "\$RUNNER_TEMP\/test-full-suite"/);
  assert.match(text, /node scripts\/test-full\.js --phase suite --tap tests\.tap --keep --work "\$RUNNER_TEMP\/test-full-suite" > test-full-suite\.json 2>&1 \|\| true/);
  for (const retained of ['CRLF', 'bubblewrap', 'pi', 'git', 'TMPDIR']) assert.match(text, new RegExp(retained, 'i'));
});

test('W5 triage maps platforms, writes reports, appends summary, and propagates status', () => {
  const text = workflow();
  assert.match(text, /Linux[\s\S]*?linux/);
  assert.match(text, /macOS[\s\S]*?darwin/);
  assert.match(text, /Windows[\s\S]*?win32/);
  assert.match(text, /scripts\/ci-triage\.js[\s\S]*?--markdown\s+triage\.md[\s\S]*?--json\s+triage\.json/);
  assert.match(text, /triage\.md\s*>>\s*["']?\$GITHUB_STEP_SUMMARY["']?/);
  assert.match(text, /exit\s+["']?\$[A-Za-z_][A-Za-z0-9_]*["']?/);
});

test('W6 journeys run after triage and evidence uploads both full-test summaries', () => {
  const text = workflow();
  assert.match(text, /if:\s*\$\{\{\s*!cancelled\(\)\s*&&\s*steps\.journeys\.outputs\.run == 'true'\s*\}\}/);
  assert.match(text, /node scripts\/test-full\.js --phase journeys --keep --work "\$RUNNER_TEMP\/test-full-journeys" \| tee test-full-journeys\.json/);
  assert.match(text, /if:\s*(?:\$\{\{\s*)?always\(\)(?:\s*\}\})?/);
  for (const file of ['environment.txt', 'pi-help.txt', 'tests.tap', 'triage.md', 'triage.json', 'test-full-suite.json', 'test-full-journeys.json']) {
    assert.match(text, new RegExp(`^\\s+${file.replaceAll('.', '\\.') }\\s*$`, 'm'));
  }
  assert.match(text, /\$\{\{ runner\.temp \}\}\/test-full-journeys\/\*\.tap/);
});
