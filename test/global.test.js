import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const implementation = path.join(repoRoot, 'scripts', 'global.js');
const hostTargets = {
  'claude-code': ['.claude', 'skills', 'pm-skill'],
  codex: ['.codex', 'skills', 'pm-skill'],
  gemini: ['.gemini', 'skills', 'pm-skill'],
  opencode: ['.config', 'opencode', 'skills', 'pm-skill'],
  agents: ['.agents', 'skills', 'pm-skill'],
};

async function makeSkill(root, { name = 'pm-skill', version = '9.8.7' } = {}) {
  await mkdir(path.join(root, 'scripts'), { recursive: true });
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, 'hosts', 'pmp'), { recursive: true });
  await cp(implementation, path.join(root, 'scripts', 'global.js'));
  await cp(path.join(repoRoot, 'src', 'global-hosts.js'), path.join(root, 'src', 'global-hosts.js'));
  await cp(path.join(repoRoot, 'hosts', 'pmp', 'SKILL.md'), path.join(root, 'hosts', 'pmp', 'SKILL.md'));
  await writeFile(path.join(root, 'package.json'), `${JSON.stringify({ name, version, type: 'module' }, null, 2)}\n`);
  await writeFile(path.join(root, 'SKILL.md'), '# 测试技能\n');
  await writeFile(path.join(root, 'src', 'project-cli.js'), 'export {};\n');
}

async function fixture(options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pm-global-test-'));
  const home = options.homeInsideSource
    ? path.join(root, 'source', 'home')
    : path.join(root, 'home');
  const source = path.join(root, 'source');
  await makeSkill(source);
  await mkdir(home, { recursive: true });
  return {
    root,
    home,
    source,
    script: path.join(source, 'scripts', 'global.js'),
    target(host) {
      return path.join(home, ...hostTargets[host]);
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

function run(fx, args) {
  return spawnSync(process.execPath, [fx.script, ...args], {
    cwd: fx.source,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: fx.home,
      USERPROFILE: fx.home,
      HOMEDRIVE: path.parse(fx.home).root,
      HOMEPATH: fx.home.slice(path.parse(fx.home).root.length),
    },
  });
}

function nonemptyLines(text) {
  return text.split(/\r?\n/u).filter((line) => line.length > 0);
}

function successJson(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const lines = nonemptyLines(result.stdout);
  assert.equal(lines.length, 1, `stdout 应只有一行，实际为：${result.stdout}`);
  return JSON.parse(lines[0]);
}

function failureJson(result) {
  assert.equal(result.status, 1, `预期失败，stdout=${result.stdout}\nstderr=${result.stderr}`);
  assert.equal(result.stdout, '');
  const lines = nonemptyLines(result.stderr);
  assert.equal(lines.length, 1, `stderr 应只有一行，实际为：${result.stderr}`);
  const body = JSON.parse(lines[0]);
  assert.equal(typeof body.error?.code, 'string');
  assert.equal(typeof body.error?.message, 'string');
  return body;
}

function hostResult(body, host) {
  assert.equal(typeof body.source, 'string');
  assert.equal(body.version, '9.8.7');
  assert.ok(Array.isArray(body.hosts));
  const found = body.hosts.find((item) => item.host === host);
  assert.ok(found, `缺少宿主 ${host}：${JSON.stringify(body)}`);
  return found;
}

async function exists(target) {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function makeIndependent(target, marker = '旧版本') {
  await mkdir(path.join(target, 'src'), { recursive: true });
  await writeFile(path.join(target, 'package.json'), `${JSON.stringify({ name: 'pm-skill', version: '1.0.0' })}\n`);
  await writeFile(path.join(target, 'SKILL.md'), '# 旧技能\n');
  await writeFile(path.join(target, 'src', 'project-cli.js'), 'export {};\n');
  await writeFile(path.join(target, 'marker.txt'), marker);
}

async function makeDirLink(linkPath, target) {
  await mkdir(path.dirname(linkPath), { recursive: true });
  await symlink(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

async function findMarker(root, expected, excluded = new Set()) {
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    if (excluded.has(path.resolve(current))) continue;
    const stat = await lstat(current);
    if (stat.isSymbolicLink()) continue;
    if (!stat.isDirectory()) continue;
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(child);
      if (entry.isFile() && entry.name === 'marker.txt') {
        if ((await readFile(child, 'utf8')) === expected) return child;
      }
    }
  }
  return null;
}

test('--help 可用，参数错误列出允许值', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());

  const help = run(fx, ['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /doctor/u);
  assert.match(help.stdout, /install/u);
  assert.match(help.stdout, /rollback/u);
  assert.match(help.stdout, /--write/u);

  const invalid = failureJson(run(fx, ['install', '--host', 'unknown']));
  const rendered = JSON.stringify(invalid);
  for (const host of Object.keys(hostTargets)) assert.match(rendered, new RegExp(host, 'u'));
});

test('doctor 默认检查全部宿主，且不创建宿主目录', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());

  const body = successJson(run(fx, ['doctor']));
  assert.equal(path.resolve(body.source), await realpath(fx.source));
  assert.equal(body.version, '9.8.7');
  assert.deepEqual(new Set(body.hosts.map(({ host }) => host)), new Set(Object.keys(hostTargets)));
  for (const item of body.hosts) {
    assert.equal(item.status, 'missing');
    assert.equal(await exists(fx.target(item.host)), false);
  }
});

test('install 无 --write 只预览；写入后链接、核验且重复执行幂等', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());
  const target = fx.target('agents');

  const preview = hostResult(successJson(run(fx, ['install', '--host', 'agents'])), 'agents');
  assert.equal(preview.status, 'missing');
  assert.equal(await exists(target), false);

  const installed = hostResult(successJson(run(fx, ['install', '--host', 'agents', '--write'])), 'agents');
  assert.equal(installed.status, 'linked');
  assert.equal((await lstat(target)).isSymbolicLink(), true);
  assert.equal(await realpath(target), await realpath(fx.source));

  const again = hostResult(successJson(run(fx, ['install', '--host', 'agents', '--write'])), 'agents');
  assert.equal(again.status, 'linked');
  assert.equal(await realpath(target), await realpath(fx.source));
});

test('doctor 区分 independent、foreign、broken、conflict 与 source', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());

  await makeIndependent(fx.target('claude-code'));
  const foreignDir = path.join(fx.root, 'foreign');
  await mkdir(foreignDir);
  await makeDirLink(fx.target('codex'), foreignDir);
  await makeDirLink(fx.target('gemini'), path.join(fx.root, '不存在'));
  await mkdir(path.dirname(fx.target('opencode')), { recursive: true });
  await writeFile(fx.target('opencode'), '不是目录\n');

  assert.equal(hostResult(successJson(run(fx, ['doctor', '--host', 'claude-code'])), 'claude-code').status, 'independent');
  assert.equal(hostResult(successJson(run(fx, ['doctor', '--host', 'codex'])), 'codex').status, 'foreign');
  assert.equal(hostResult(successJson(run(fx, ['doctor', '--host', 'gemini'])), 'gemini').status, 'broken');
  assert.equal(hostResult(successJson(run(fx, ['doctor', '--host', 'opencode'])), 'opencode').status, 'conflict');

  const sourceRoot = await mkdtemp(path.join(os.tmpdir(), 'pm-global-source-test-'));
  t.after(() => rm(sourceRoot, { recursive: true, force: true }));
  const sourceHome = path.join(sourceRoot, 'home');
  const sourceTarget = path.join(sourceHome, ...hostTargets.agents);
  await makeSkill(sourceTarget);
  const sourceRun = spawnSync(process.execPath, [path.join(sourceTarget, 'scripts', 'global.js'), 'doctor', '--host', 'agents'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: sourceHome, USERPROFILE: sourceHome },
  });
  assert.equal(hostResult(successJson(sourceRun), 'agents').status, 'source');
});

test('install 拒绝文件、外来目录和未明确迁移的旧独立技能', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());

  await mkdir(path.dirname(fx.target('agents')), { recursive: true });
  await writeFile(fx.target('agents'), '冲突\n');
  failureJson(run(fx, ['install', '--host', 'agents', '--write']));
  assert.equal(await readFile(fx.target('agents'), 'utf8'), '冲突\n');

  await rm(fx.target('agents'));
  await mkdir(fx.target('agents'));
  await writeFile(path.join(fx.target('agents'), 'foreign.txt'), '保留\n');
  failureJson(run(fx, ['install', '--host', 'agents', '--migrate', '--write']));
  assert.equal(await readFile(path.join(fx.target('agents'), 'foreign.txt'), 'utf8'), '保留\n');

  await rm(fx.target('agents'), { recursive: true });
  await makeIndependent(fx.target('agents'));
  failureJson(run(fx, ['install', '--host', 'agents', '--write']));
  assert.equal(await readFile(path.join(fx.target('agents'), 'marker.txt'), 'utf8'), '旧版本');
});

test('迁移旧独立技能到发现目录外，rollback 恢复原对象', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());
  const target = fx.target('agents');
  await makeIndependent(target, '迁移保留');

  const preview = hostResult(successJson(run(fx, ['install', '--host', 'agents', '--migrate'])), 'agents');
  assert.equal(preview.status, 'independent');
  assert.equal((await lstat(target)).isDirectory(), true);

  const installed = hostResult(successJson(run(fx, ['install', '--host', 'agents', '--migrate', '--write'])), 'agents');
  assert.equal(installed.status, 'linked');
  assert.equal(await realpath(target), await realpath(fx.source));
  const marker = await findMarker(fx.home, '迁移保留', new Set([path.resolve(target)]));
  assert.ok(marker, '迁移备份应保留在用户目录内');
  assert.equal(path.resolve(marker).startsWith(path.resolve(path.dirname(target)) + path.sep), false, '备份不得留在技能发现目录内');

  const rolledBack = hostResult(successJson(run(fx, ['rollback', '--host', 'agents', '--write'])), 'agents');
  assert.equal(rolledBack.status, 'independent');
  assert.equal((await lstat(target)).isDirectory(), true);
  assert.equal(await readFile(path.join(target, 'marker.txt'), 'utf8'), '迁移保留');
});

test('迁移坏链接时保留链接对象，rollback 恢复同一坏链接', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());
  const target = fx.target('agents');
  const missing = path.join(fx.root, 'old-missing');
  await makeDirLink(target, missing);
  const originalLink = await readlink(target);

  assert.equal(hostResult(successJson(run(fx, ['install', '--host', 'agents', '--migrate', '--write'])), 'agents').status, 'linked');
  assert.equal(await realpath(target), await realpath(fx.source));

  assert.equal(hostResult(successJson(run(fx, ['rollback', '--host', 'agents', '--write'])), 'agents').status, 'broken');
  assert.equal((await lstat(target)).isSymbolicLink(), true);
  assert.equal(await readlink(target), originalLink);
});

test('循环链接和穿过普通文件的坏链接可迁移并原样恢复', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());
  const file = path.join(fx.root, 'file');
  await writeFile(file, '保留');
  for (const [host, destination] of [['agents', fx.target('agents')], ['codex', path.join(file, 'child')]]) {
    const target = fx.target(host);
    await mkdir(path.dirname(target), { recursive: true });
    // 此处专测目录符号链接；Windows 默认使用的 junction 由其他用例覆盖。
    try {
      await symlink(destination, target, 'dir');
    } catch (error) {
      if (process.platform === 'win32' && error.code === 'EPERM') {
        return t.skip('Windows创建符号链接需要特权');
      }
      throw error;
    }
    const check = (...args) => hostResult(successJson(run(fx, [...args, '--host', host])), host).status;
    assert.equal(check('doctor'), 'broken');
    assert.equal(check('install', '--migrate', '--write'), 'linked');
    assert.equal(check('rollback', '--write'), 'broken');
    assert.equal(await readlink(target), destination);
  }
  assert.equal(await readFile(file, 'utf8'), '保留');
});

test('迁移外链不能移动或修改其指向目录', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());
  const target = fx.target('agents');
  const external = path.join(fx.root, 'external-skill');
  await makeIndependent(external, '外部内容');
  await makeDirLink(target, external);
  const originalLink = await readlink(target);

  successJson(run(fx, ['install', '--host', 'agents', '--migrate', '--write']));
  assert.equal(await readFile(path.join(external, 'marker.txt'), 'utf8'), '外部内容');
  successJson(run(fx, ['rollback', '--host', 'agents', '--write']));
  assert.equal((await lstat(target)).isSymbolicLink(), true);
  assert.equal(await readlink(target), originalLink);
  assert.equal(await readFile(path.join(external, 'marker.txt'), 'utf8'), '外部内容');
});

test('迁移拒绝含 .pm 的目录并原样保留', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());
  const target = fx.target('agents');
  await makeIndependent(target);
  await mkdir(path.join(target, 'nested', '.pm'), { recursive: true });
  await writeFile(path.join(target, 'nested', '.pm', 'plan.db'), '不得移动\n');

  failureJson(run(fx, ['install', '--host', 'agents', '--migrate', '--write']));
  assert.equal(await readFile(path.join(target, 'nested', '.pm', 'plan.db'), 'utf8'), '不得移动\n');
  assert.equal((await lstat(target)).isDirectory(), true);
});

test('拒绝父目录链接越界，且不触碰链接外内容', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());
  const outside = path.join(fx.root, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'sentinel.txt'), '安全\n');
  await makeDirLink(path.join(fx.home, '.agents'), outside);

  failureJson(run(fx, ['install', '--host', 'agents', '--write']));
  assert.equal(await readFile(path.join(outside, 'sentinel.txt'), 'utf8'), '安全\n');
  assert.equal(await exists(path.join(outside, 'skills', 'pm-skill')), false);
});

test('rollback 仅撤销本工具管理且仍指向本源的链接', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());
  const target = fx.target('agents');

  successJson(run(fx, ['install', '--host', 'agents', '--write']));
  const rolledBack = hostResult(successJson(run(fx, ['rollback', '--host', 'agents', '--write'])), 'agents');
  assert.equal(rolledBack.status, 'missing');
  assert.equal(await exists(target), false);

  const foreign = path.join(fx.root, 'foreign');
  await mkdir(foreign);
  await makeDirLink(target, foreign);
  failureJson(run(fx, ['rollback', '--host', 'agents', '--write']));
  assert.equal(await realpath(target), await realpath(foreign));
});

test('源技能无效时失败，且只输出结构化错误', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());
  await rm(path.join(fx.source, 'src', 'project-cli.js'));
  failureJson(run(fx, ['doctor']));
  for (const targetParts of Object.values(hostTargets)) {
    assert.equal(await exists(path.join(fx.home, ...targetParts)), false);
  }
});

test('两个 CLI 共享同一路径源，源目录原位升级后立即看到新版', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());

  successJson(run(fx, ['install', '--host', 'agents', '--write']));
  successJson(run(fx, ['install', '--host', 'codex', '--write']));
  await rm(fx.source, { recursive: true });
  await makeSkill(fx.source, { version: '10.0.0' });
  await writeFile(path.join(fx.source, 'new-version.txt'), '新版文件\n');

  for (const host of ['agents', 'codex']) {
    const packageBody = JSON.parse(await readFile(path.join(fx.target(host), 'package.json'), 'utf8'));
    assert.equal(packageBody.version, '10.0.0');
    assert.equal(await readFile(path.join(fx.target(host), 'new-version.txt'), 'utf8'), '新版文件\n');
  }
  const doctor = successJson(run(fx, ['doctor']));
  assert.equal(doctor.version, '10.0.0');
  assert.equal(doctor.hosts.find(({ host }) => host === 'agents')?.status, 'linked');
  assert.equal(doctor.hosts.find(({ host }) => host === 'codex')?.status, 'linked');
});

test('原有手工同源链接安装幂等，但 rollback 不得接管', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());
  const target = fx.target('agents');
  await makeDirLink(target, fx.source);

  assert.equal(hostResult(successJson(run(fx, ['install', '--host', 'agents', '--write'])), 'agents').status, 'linked');
  assert.equal(await realpath(target), await realpath(fx.source));
  const pmp = path.join(path.dirname(target), "pmp");
  assert.equal(await exists(pmp), true);
  successJson(run(fx, ["rollback", "--host", "agents", "--write"]));
  assert.equal(await exists(pmp), false);
  failureJson(run(fx, ['rollback', '--host', 'agents', '--write']));
  assert.equal(await realpath(target), await realpath(fx.source));
});

test('受管状态目录被外链替换时 rollback 拒绝且不改外部内容', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());
  const target = fx.target('agents');
  await makeIndependent(target, '待恢复');
  successJson(run(fx, ['install', '--host', 'agents', '--migrate', '--write']));

  const state = path.join(path.dirname(path.dirname(target)), '.pm-skill-global');
  assert.equal((await lstat(state)).isDirectory(), true);
  const external = path.join(fx.root, 'external-managed-state');
  await writeFile(path.join(state, 'sentinel.txt'), '外部不得改动\n');
  await mkdir(path.dirname(external), { recursive: true });
  await rename(state, external);
  await makeDirLink(state, external);

  failureJson(run(fx, ['rollback', '--host', 'agents', '--write']));
  assert.equal(await readFile(path.join(external, 'sentinel.txt'), 'utf8'), '外部不得改动\n');
  assert.equal(await realpath(target), await realpath(fx.source));
});

test('回滚只接受工具写入的固定备份路径，拒绝含 .. 的篡改记录', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());
  const target = fx.target('agents');
  await makeIndependent(target);
  successJson(run(fx, ['install', '--host', 'agents', '--migrate', '--write']));
  const state = path.join(fx.home, '.agents', '.pm-skill-global');
  const file = path.join(state, 'agents.json');
  const record = JSON.parse(await readFile(file, 'utf8'));
  await mkdir(path.join(state, 'sub'));
  record.backup = `${state}${path.sep}sub${path.sep}..${path.sep}agents.previous`;
  await writeFile(file, JSON.stringify(record));
  failureJson(run(fx, ['rollback', '--host', 'agents', '--write']));
  assert.equal(await realpath(target), await realpath(fx.source));
});

test('迁移不接管借用其他技能 src 目录的外来目录', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());
  const target = fx.target('agents');
  await makeIndependent(target);
  await rm(path.join(target, 'src'), { recursive: true });
  await makeDirLink(path.join(target, 'src'), path.join(fx.source, 'src'));
  failureJson(run(fx, ['install', '--host', 'agents', '--migrate', '--write']));
  assert.equal((await lstat(target)).isDirectory(), true);
});

test('--host constructor 按非法参数处理并列出全部宿主', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());

  const error = failureJson(run(fx, ['doctor', '--host', 'constructor']));
  const rendered = JSON.stringify(error);
  for (const host of Object.keys(hostTargets)) assert.match(rendered, new RegExp(host, 'u'));
});

test('rollback 缺少 --write 时只预览', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());
  const target = fx.target('agents');
  successJson(run(fx, ['install', '--host', 'agents', '--write']));

  const preview = hostResult(successJson(run(fx, ['rollback', '--host', 'agents'])), 'agents');
  assert.equal(preview.status, 'linked');
  assert.equal(await realpath(target), await realpath(fx.source));
});

test('--migrate 对冲突文件的预览不得宣称可执行迁移', async (t) => {
  const fx = await fixture();
  t.after(() => fx.cleanup());
  const target = fx.target('agents');
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, '冲突文件\n');

  const result = run(fx, ['install', '--host', 'agents', '--migrate']);
  if (result.status === 0) {
    const item = hostResult(successJson(result), 'agents');
    assert.equal(item.action, 'blocked');
  } else {
    failureJson(result);
  }
  assert.equal(await readFile(target, 'utf8'), '冲突文件\n');
});
