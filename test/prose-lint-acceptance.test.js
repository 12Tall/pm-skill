import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { PROSE_LIMIT, findLongProse } from '../src/prose-lint.js';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const rootDocs = ['README.md', 'SKILL.md', 'AGENTS.md'];

function markdownScope(root) {
  const files = rootDocs.map((name) => join(root, name));
  const docsDir = join(root, 'docs');
  const topLevelDocs = readdirSync(docsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => join(docsDir, entry.name));
  return [...files, ...topLevelDocs].sort((a, b) => relative(root, a).localeCompare(relative(root, b)));
}

function relativeName(root, file) {
  return relative(root, file).split('\\').join('/');
}

function checkRepository(root, baseline) {
  const scope = markdownScope(root);
  const scopeNames = new Set(scope.map((file) => relativeName(root, file)));
  const violations = [];

  for (const file of scope) {
    const name = relativeName(root, file);
    const findings = findLongProse(readFileSync(file, 'utf8'));
    const expected = baseline[name] ?? 0;
    if (findings.length > expected) {
      violations.push({
        type: 'increase',
        file: name,
        message: findings.map(({ line, length }) => `${name}:${line}:${length}`).join('\n'),
      });
    } else if (findings.length < expected) {
      violations.push({
        type: 'decrease',
        file: name,
        message: `${name}: lower baseline from ${expected} to ${findings.length}`,
      });
    }
  }

  for (const name of Object.keys(baseline)) {
    if (!scopeNames.has(name)) {
      violations.push({ type: 'stale', file: name, message: `${name}: not in prose-check scope` });
    }
  }
  return violations;
}

function makeSyntheticRepo() {
  const root = mkdtempSync(join(tmpdir(), 'prose-lint-acceptance-'));
  mkdirSync(join(root, 'docs', 'nested'), { recursive: true });
  for (const name of rootDocs) writeFileSync(join(root, name), '# short\n');
  writeFileSync(join(root, 'docs', 'guide.md'), '# short\n');
  writeFileSync(join(root, 'docs', 'notes.txt'), 'ignored\n');
  writeFileSync(join(root, 'docs', 'nested', 'hidden.md'), 'x'.repeat(121));
  return root;
}

function assertInvalid(call) {
  assert.throws(call, (error) => error instanceof Error && error.code === 'INVALID_ARGUMENT');
}

test('L1 validates markdown and limit with INVALID_ARGUMENT', () => {
  for (const markdown of [null, undefined, 42, {}, []]) {
    assertInvalid(() => findLongProse(markdown));
  }
  for (const limit of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '120', null]) {
    assertInvalid(() => findLongProse('text', { limit }));
  }
});

test('L2 reports limit+1 code points but not exactly limit', () => {
  assert.deepEqual(findLongProse('😀'.repeat(120)), []);
  assert.deepEqual(findLongProse('😀'.repeat(121)), [{ line: 1, length: 121 }]);
  assert.equal(PROSE_LIMIT, 120);
});

test('L3 excludes structural lines and fenced code, and ends surrounding paragraphs', () => {
  const long = 'x'.repeat(121);
  const markdown = [
    long.slice(0, 70),
    `# ${long}`,
    long.slice(70),
    '  | ok |',
    `  > ${long}`,
    `  <div>${long}</div>`,
    `  ![alt](${long})`,
    `  ---${long}`,
    '```js',
    long,
    '```',
    '~~~',
    long,
    '~~~',
  ].join('\n');
  assert.deepEqual(findLongProse(markdown), []);
});

test('L4 exempts paragraphs ending in ASCII or full-width question marks', () => {
  assert.deepEqual(findLongProse(`${'x'.repeat(121)}?\n\n${'你'.repeat(121)}？`), []);
});

test('L5 treats CRLF and LF identically', () => {
  const lf = `${'a'.repeat(61)}\n${'b'.repeat(60)}\n\nshort`;
  assert.deepEqual(findLongProse(lf.replaceAll('\n', '\r\n')), findLongProse(lf));
});

test('L6 returns findings in ascending paragraph-start line order', () => {
  const findings = findLongProse(`short\n\n${'a'.repeat(121)}\n\n# break\n${'b'.repeat(121)}`);
  assert.deepEqual(findings, [{ line: 3, length: 121 }, { line: 6, length: 121 }]);
});

test('D1 scope is three root documents plus only top-level docs/*.md', (t) => {
  const root = makeSyntheticRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(markdownScope(root).map((file) => relativeName(root, file)), [
    'AGENTS.md',
    'docs/guide.md',
    'README.md',
    'SKILL.md',
  ]);
});

test('D2 baseline has sorted keys and only positive integer counts', () => {
  const text = readFileSync(join(repoRoot, 'test/fixtures/prose-baseline.json'), 'utf8');
  const baseline = JSON.parse(text);
  const keys = Object.keys(baseline);
  assert.deepEqual(keys, [...keys].sort());
  for (const [name, count] of Object.entries(baseline)) {
    assert.equal(Number.isInteger(count) && count > 0, true, `${name} must have a positive integer count`);
  }
});

test('D3 an increase fails with every file:line:length finding', (t) => {
  const root = makeSyntheticRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'docs', 'guide.md'), `${'a'.repeat(121)}\n\n${'b'.repeat(122)}\n`);
  const violations = checkRepository(root, { 'docs/guide.md': 1 });
  assert.deepEqual(violations, [{
    type: 'increase',
    file: 'docs/guide.md',
    message: 'docs/guide.md:1:121\ndocs/guide.md:3:122',
  }]);
});

test('D4 a decrease fails and requests lowering the baseline to actual count', (t) => {
  const root = makeSyntheticRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'SKILL.md'), `${'x'.repeat(121)}\n`);
  assert.deepEqual(checkRepository(root, { 'SKILL.md': 2 }), [{
    type: 'decrease',
    file: 'SKILL.md',
    message: 'SKILL.md: lower baseline from 2 to 1',
  }]);
});

test('D5 baseline entries for missing or out-of-scope files fail', (t) => {
  const root = makeSyntheticRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const violations = checkRepository(root, {
    'docs/missing.md': 1,
    'docs/nested/hidden.md': 1,
  });
  assert.deepEqual(violations.map(({ type, file }) => ({ type, file })), [
    { type: 'stale', file: 'docs/missing.md' },
    { type: 'stale', file: 'docs/nested/hidden.md' },
  ]);
});

test('D1-D5 independent real-repository result agrees with docs-prose test', () => {
  const baseline = JSON.parse(readFileSync(join(repoRoot, 'test/fixtures/prose-baseline.json'), 'utf8'));
  const independentPassed = checkRepository(repoRoot, baseline).length === 0;
  let checkerPassed = true;
  try {
    execFileSync(process.execPath, ['--test', 'test/docs-prose.test.js'], { cwd: repoRoot, stdio: 'pipe' });
  } catch {
    checkerPassed = false;
  }
  assert.equal(checkerPassed, independentPassed);
});

test('D documentation entry exists in docs/testing.md', () => {
  const testingDoc = readFileSync(join(repoRoot, 'docs/testing.md'), 'utf8');
  assert.match(testingDoc, /\[结构化优先检查\]\(\.\.\/AGENTS\.md\).*文字段落、列表项、表格单元格≤120码点（跳过frontmatter）、基线只降.*`test\/prose-lint\.test\.js`、`test\/docs-prose\.test\.js`/);
});
