import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const projectCli = path.join(repoRoot, 'src', 'project-cli.js');
const backupCli = path.join(repoRoot, 'src', 'backup-cli.js');

function invoke(script, args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const text = (result.stdout || result.stderr).trim();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text.split(/\r?\n/).at(-1));
    } catch {
      // Assertions below report the complete process result.
    }
  }
  return { ...result, json };
}

function expectSuccess(result, label) {
  assert.equal(
    result.status,
    0,
    `${label} failed\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
  );
  assert.ok(result.json, `${label} did not return JSON`);
  return result.json;
}

function expectError(result, code, label) {
  assert.notEqual(result.status, 0, `${label} unexpectedly succeeded`);
  assert.equal(result.json?.error?.code, code, `${label}: ${result.stderr || result.stdout}`);
  return result.json.error;
}

async function setupProject(t, suffix = 'project') {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'pm-doc-acceptance-'));
  const project = path.join(tempRoot, suffix);
  await mkdir(project);
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const initialized = expectSuccess(
    invoke(projectCli, ['init', '--project', project, '--name', 'Document acceptance', '--objective', 'Verify E-DOCUMENTS-TABLE']),
    'project init',
  );
  return { tempRoot, project, initialized };
}

async function apply(project, expectedRevision, changes, name = 'apply') {
  const file = path.join(path.dirname(project), `${name}-${randomUUID()}.json`);
  await writeFile(file, `${JSON.stringify({
    expectedRevision,
    actor: 'document-acceptance',
    reason: name,
    changes,
  })}\n`);
  return invoke(projectCli, ['apply', '--project', project, '--file', file]);
}

function projectCommand(project, command, args = []) {
  return invoke(projectCli, [command, '--project', project, ...args]);
}

function digest(body) {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

function documentFields({ id, kind, title, body, path: filePath = null, sha256, bytes, nodeId = null, inputId = null, createdRevision, updatedRevision }) {
  return {
    id,
    kind,
    title,
    ...(body === undefined ? {} : { body }),
    path: filePath,
    sha256,
    bytes,
    nodeId,
    inputId,
    createdRevision,
    updatedRevision,
  };
}

test('读取三命令：扩展不存在时只读、返回空结果且 doc 为 NOT_FOUND', async (t) => {
  const { project, initialized } = await setupProject(t);

  assert.deepEqual(expectSuccess(projectCommand(project, 'docs'), 'docs'), {
    projectId: initialized.id,
    revision: 1,
    items: [],
  });
  assert.deepEqual(expectSuccess(projectCommand(project, 'doc-check'), 'doc-check'), {
    projectId: initialized.id,
    revision: 1,
    ok: true,
    changed: [],
    missing: [],
  });
  expectError(projectCommand(project, 'doc', ['--id', 'absent']), 'NOT_FOUND', 'doc absent');
});

test('A1/A7/读取：文本新增计算摘要与字节数，列表排序过滤，更新仅推进 updatedRevision', async (t) => {
  const { project, initialized } = await setupProject(t);
  const body = '正文🙂\nsecond line';
  const added = expectSuccess(await apply(project, 1, [
    { op: 'doc.add', id: 'z-note', kind: 'note', title: ' Note Z ', body },
    { op: 'doc.add', id: 'a-report', kind: 'report', title: 'Report A', body: 'A' },
  ], 'text-add'), 'text add');
  assert.equal(added.revision, 2);

  const docs = expectSuccess(projectCommand(project, 'docs'), 'docs after text add');
  assert.equal(docs.projectId, initialized.id);
  assert.equal(docs.revision, 2);
  assert.deepEqual(docs.items.map(({ id }) => id), ['a-report', 'z-note']);
  assert.ok(docs.items.every((item) => !Object.hasOwn(item, 'body')));

  const filtered = expectSuccess(projectCommand(project, 'docs', ['--kind', 'note']), 'docs kind filter');
  assert.deepEqual(filtered.items.map(({ id }) => id), ['z-note']);

  assert.deepEqual(expectSuccess(projectCommand(project, 'doc', ['--id', 'z-note']), 'read text document').document,
    documentFields({
      id: 'z-note', kind: 'note', title: 'Note Z', body, sha256: digest(body),
      bytes: Buffer.byteLength(body), createdRevision: 2, updatedRevision: 2,
    }));

  expectSuccess(await apply(project, 2, [
    { op: 'doc.update', id: 'z-note', patch: { title: 'Updated note' } },
  ], 'title-update'), 'title update');
  const updated = expectSuccess(projectCommand(project, 'doc', ['--id', 'z-note']), 'read updated document').document;
  assert.equal(updated.createdRevision, 2);
  assert.equal(updated.updatedRevision, 3);
  assert.equal(updated.title, 'Updated note');
  assert.equal(updated.body, body);
});

test('A1/A3：文本拒绝文件元数据；未知字段、错误类型、超限使整批回滚', async (t) => {
  const invalidCases = [
    ['text path', { op: 'doc.add', id: 'bad-path', kind: 'note', title: 'Bad', body: 'x', path: 'x.txt' }],
    ['text sha256', { op: 'doc.add', id: 'bad-sha', kind: 'note', title: 'Bad', body: 'x', sha256: '0'.repeat(64) }],
    ['text bytes', { op: 'doc.add', id: 'bad-bytes', kind: 'note', title: 'Bad', body: 'x', bytes: 1 }],
    ['unknown field', { op: 'doc.add', id: 'bad-extra', kind: 'note', title: 'Bad', body: 'x', extra: true }],
    ['wrong type', { op: 'doc.add', id: 'bad-type', kind: 'note', title: 'Bad', body: 1 }],
    ['title over 300 code points', { op: 'doc.add', id: 'bad-title', kind: 'note', title: 'x'.repeat(301), body: 'x' }],
    ['body over 1000000 UTF-8 bytes', { op: 'doc.add', id: 'bad-body', kind: 'note', title: 'Bad', body: '🙂'.repeat(250_001) }],
  ];

  for (const [label, change] of invalidCases) {
    await t.test(label, async (t) => {
      const { project } = await setupProject(t, label.replaceAll(' ', '-'));
      const result = await apply(project, 1, [
        { op: 'node.add', id: 'must-rollback', title: 'Must roll back' },
        change,
      ], `invalid-${change.id}`);
      expectError(result, 'INVALID_ARGUMENT', label);
      const docs = expectSuccess(projectCommand(project, 'docs'), `${label} docs rollback`);
      assert.equal(docs.revision, 1);
      assert.deepEqual(docs.items, []);
      assert.deepEqual(expectSuccess(projectCommand(project, 'tree'), `${label} node rollback`), []);
    });
  }
});

test('A2/A8/doc-check：file 必填约束、唯一 path、正文为空及 changed/missing 检测', async (t) => {
  const { project, initialized } = await setupProject(t);
  await mkdir(path.join(project, 'assets'));
  const content = Buffer.from('indexed file\n');
  await writeFile(path.join(project, 'assets', 'one.txt'), content);
  const sha256 = createHash('sha256').update(content).digest('hex');

  expectSuccess(await apply(project, 1, [{
    op: 'doc.add', id: 'file-1', kind: 'file', title: 'Indexed file',
    path: 'assets/one.txt', sha256, bytes: content.byteLength,
  }], 'file-add'), 'file add');
  const fileDoc = expectSuccess(projectCommand(project, 'doc', ['--id', 'file-1']), 'read file document').document;
  assert.equal(fileDoc.body, '');
  assert.equal(fileDoc.path, 'assets/one.txt');

  assert.deepEqual(expectSuccess(projectCommand(project, 'doc-check'), 'unchanged file check'), {
    projectId: initialized.id,
    revision: 2,
    ok: true,
    changed: [],
    missing: [],
  }, 'doc-check must report an unchanged indexed file as ok');

  await writeFile(path.join(project, 'assets', 'one.txt'), 'changed');
  const changed = expectSuccess(projectCommand(project, 'doc-check'), 'changed file check');
  assert.equal(changed.ok, false);
  assert.deepEqual(changed.missing, []);
  assert.equal(changed.changed.length, 1);
  assert.equal(changed.changed[0].id, 'file-1');
  assert.equal(changed.changed[0].path, 'assets/one.txt');

  await rm(path.join(project, 'assets', 'one.txt'));
  const missing = expectSuccess(projectCommand(project, 'doc-check'), 'missing file check');
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.changed, []);
  assert.deepEqual(missing.missing, [{ id: 'file-1', path: 'assets/one.txt' }]);

  for (const [label, change] of [
    ['missing path', { op: 'doc.add', id: 'bad-file-1', kind: 'file', title: 'Bad', sha256, bytes: 1 }],
    ['body supplied', { op: 'doc.add', id: 'bad-file-2', kind: 'file', title: 'Bad', body: '', path: 'b', sha256, bytes: 1 }],
    ['parent segment', { op: 'doc.add', id: 'bad-file-3', kind: 'file', title: 'Bad', path: '../outside', sha256, bytes: 1 }],
  ]) {
    expectError(await apply(project, 2, [change], `invalid-file-${change.id}`), 'INVALID_ARGUMENT', label);
  }

  expectError(await apply(project, 2, [{
    op: 'doc.add', id: 'file-duplicate-path', kind: 'file', title: 'Duplicate path',
    path: 'assets/one.txt', sha256, bytes: content.byteLength,
  }], 'duplicate-path'), 'CONFLICT', 'duplicate file path');
  assert.equal(expectSuccess(projectCommand(project, 'docs'), 'docs after rejected file operations').revision, 2);
});

test('A4：重复 add 为 CONFLICT；不存在 update/remove 为 NOT_FOUND', async (t) => {
  const { project } = await setupProject(t);
  expectSuccess(await apply(project, 1, [
    { op: 'doc.add', id: 'duplicate', kind: 'task', title: 'Task', body: 'body' },
  ], 'initial-document'), 'initial document');

  expectError(await apply(project, 2, [
    { op: 'doc.add', id: 'duplicate', kind: 'task', title: 'Again', body: 'body' },
  ], 'duplicate-document'), 'CONFLICT', 'duplicate doc.add');
  expectError(await apply(project, 2, [
    { op: 'doc.update', id: 'absent', patch: { title: 'No' } },
  ], 'missing-update'), 'NOT_FOUND', 'missing doc.update');
  expectError(await apply(project, 2, [
    { op: 'doc.remove', id: 'absent' },
  ], 'missing-remove'), 'NOT_FOUND', 'missing doc.remove');
});

test('A5/读取 node 过滤：同批较早建立的 node/input 可引用，外键须存在，null 可清除', async (t) => {
  const { project } = await setupProject(t);
  expectSuccess(await apply(project, 1, [
    { op: 'input.add', id: 'input-1', kind: 'user', text: 'Requirement', source: 'acceptance' },
    { op: 'node.add', id: 'node-1', title: 'Node one', inputId: 'input-1' },
    { op: 'doc.add', id: 'linked', kind: 'checkpoint', title: 'Linked', body: 'linked body', nodeId: 'node-1', inputId: 'input-1' },
  ], 'same-batch-links'), 'same-batch foreign keys');

  const linked = expectSuccess(projectCommand(project, 'doc', ['--id', 'linked']), 'read linked document').document;
  assert.equal(linked.nodeId, 'node-1');
  assert.equal(linked.inputId, 'input-1');
  assert.deepEqual(expectSuccess(projectCommand(project, 'docs', ['--node', 'node-1']), 'node filter').items.map(({ id }) => id), ['linked']);

  expectError(await apply(project, 2, [
    { op: 'doc.add', id: 'bad-link', kind: 'note', title: 'Bad link', body: 'x', nodeId: 'absent' },
  ], 'bad-link'), 'NOT_FOUND', 'nonexistent foreign key');

  expectSuccess(await apply(project, 2, [
    { op: 'doc.update', id: 'linked', patch: { nodeId: null, inputId: null } },
  ], 'clear-links'), 'clear document links');
  const cleared = expectSuccess(projectCommand(project, 'doc', ['--id', 'linked']), 'read cleared links').document;
  assert.equal(cleared.nodeId, null);
  assert.equal(cleared.inputId, null);
});

test('A6：文本 body 更新重算元数据；file 的 sha256/bytes 必须成对；空 patch 无效', async (t) => {
  const { project } = await setupProject(t);
  const oldSha = '1'.repeat(64);
  expectSuccess(await apply(project, 1, [
    { op: 'doc.add', id: 'text', kind: 'review', title: 'Text', body: 'old' },
    { op: 'doc.add', id: 'file', kind: 'file', title: 'File', path: 'file.bin', sha256: oldSha, bytes: 3 },
  ], 'documents-for-update'), 'add update fixtures');

  const newBody = '新 body 🙂';
  const newSha = '2'.repeat(64);
  expectSuccess(await apply(project, 2, [
    { op: 'doc.update', id: 'text', patch: { body: newBody } },
    { op: 'doc.update', id: 'file', patch: { sha256: newSha, bytes: 9 } },
  ], 'valid-updates'), 'valid document updates');

  const text = expectSuccess(projectCommand(project, 'doc', ['--id', 'text']), 'read updated text').document;
  assert.equal(text.sha256, digest(newBody));
  assert.equal(text.bytes, Buffer.byteLength(newBody));
  const file = expectSuccess(projectCommand(project, 'doc', ['--id', 'file']), 'read updated file').document;
  assert.equal(file.sha256, newSha);
  assert.equal(file.bytes, 9);

  expectError(await apply(project, 3, [
    { op: 'doc.update', id: 'file', patch: { sha256: oldSha } },
  ], 'unpaired-sha'), 'INVALID_ARGUMENT', 'file sha256 without bytes');
  expectError(await apply(project, 3, [
    { op: 'doc.update', id: 'file', patch: { bytes: 10 } },
  ], 'unpaired-bytes'), 'INVALID_ARGUMENT', 'file bytes without sha256');
  expectError(await apply(project, 3, [
    { op: 'doc.update', id: 'text', patch: {} },
  ], 'empty-patch'), 'INVALID_ARGUMENT', 'empty patch');
});

test('C1：包含文档扩展的备份可 check/restore，恢复后仍可读取与检查文档', async (t) => {
  const { tempRoot, project } = await setupProject(t, 'source');
  const body = 'backup body';
  await writeFile(path.join(project, 'tracked.txt'), 'tracked');
  const trackedSha = digest('tracked');
  expectSuccess(await apply(project, 1, [
    { op: 'doc.add', id: 'backup-note', kind: 'note', title: 'Backup note', body },
    { op: 'doc.add', id: 'backup-file', kind: 'file', title: 'Backup file', path: 'tracked.txt', sha256: trackedSha, bytes: 7 },
  ], 'backup-documents'), 'add backup documents');

  const archive = path.join(tempRoot, 'project-backup.sqlite');
  expectSuccess(invoke(backupCli, ['backup', '--project', project, '--out', archive]), 'backup');
  expectSuccess(invoke(backupCli, ['check', '--file', archive]), 'backup check');

  expectSuccess(await apply(project, 2, [
    { op: 'doc.remove', id: 'backup-note' },
    { op: 'doc.remove', id: 'backup-file' },
  ], 'remove-before-restore'), 'remove documents before restore');
  assert.deepEqual(expectSuccess(projectCommand(project, 'docs'), 'docs after removal').items, []);
  expectSuccess(invoke(backupCli, ['restore', '--project', project, '--file', archive, '--replace']), 'restore');

  const documents = expectSuccess(projectCommand(project, 'docs'), 'restored docs');
  assert.deepEqual(documents.items.map(({ id }) => id), ['backup-file', 'backup-note']);
  const note = expectSuccess(projectCommand(project, 'doc', ['--id', 'backup-note']), 'restored document').document;
  assert.equal(note.body, body);
  const checked = expectSuccess(projectCommand(project, 'doc-check'), 'restored doc-check');
  assert.equal(checked.ok, true);
});
