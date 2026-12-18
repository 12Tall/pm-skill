#!/usr/bin/env node

import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { HOST_NAMES, hostPaths, samePath } from '../src/global-hosts.js';

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

class CliError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function fail(code, message) {
  throw new CliError(code, message);
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function printError(error) {
  const known = error instanceof CliError;
  process.stderr.write(`${JSON.stringify({
    error: {
      code: known ? error.code : 'IO_ERROR',
      message: known ? error.message : (error?.message ?? String(error)),
    },
  })}\n`);
}

function usage() {
  return [
    '用法：',
    '  node scripts/global.js doctor [--host NAME]',
    '  node scripts/global.js install --host NAME [--write] [--migrate]',
    '  node scripts/global.js rollback --host NAME [--write]',
    `宿主：${HOST_NAMES.join(', ')}`,
    '说明：缺少 --write 时仅预览；agents 兼容 pi、Antigravity 等宿主。',
  ].join('\n');
}

function parseArgs(argv) {
  if (argv.length === 0 || argv.includes('--help')) {
    if (argv.length > 1 || (argv.length === 1 && argv[0] !== '--help')) {
      fail('INVALID_ARGUMENT', '--help 不能与其他参数同时使用');
    }
    return { command: 'help' };
  }

  const command = argv[0];
  if (!['doctor', 'install', 'rollback'].includes(command)) {
    fail('INVALID_ARGUMENT', `命令必须是 doctor、install、rollback；收到：${command}`);
  }

  let host = null;
  let write = false;
  let migrate = false;
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--host') {
      if (host !== null || index + 1 >= argv.length) {
        fail('INVALID_ARGUMENT', `--host 必须且只能提供一次；允许值：${HOST_NAMES.join(', ')}`);
      }
      host = argv[index + 1];
      index += 1;
    } else if (argument === '--write') {
      write = true;
    } else if (argument === '--migrate') {
      migrate = true;
    } else {
      fail('INVALID_ARGUMENT', `不支持的参数：${argument}；允许参数：--host、--write、--migrate、--help`);
    }
  }

  if (host !== null && !HOST_NAMES.includes(host)) {
    fail('INVALID_ARGUMENT', `未知宿主：${host}；允许值：${HOST_NAMES.join(', ')}`);
  }
  if (command !== 'doctor' && host === null) {
    fail('INVALID_ARGUMENT', `${command} 必须提供 --host；允许值：${HOST_NAMES.join(', ')}`);
  }
  if (command === 'doctor' && (write || migrate)) {
    fail('INVALID_ARGUMENT', 'doctor 只允许 --host');
  }
  if (command === 'rollback' && migrate) {
    fail('INVALID_ARGUMENT', 'rollback 只允许 --host 和 --write');
  }
  return { command, host, write, migrate };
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

async function loadJson(file, code) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    fail(code, `无法读取 ${file}：${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    fail(code, `JSON 无效：${file}`);
  }
}

async function validateSkill(root, code = 'INVALID_SKILL') {
  const packageFile = path.join(root, 'package.json');
  if (!(await lstat(packageFile).catch(() => null))?.isFile()
      || !(await lstat(path.join(root, 'src')).catch(() => null))?.isDirectory()) {
    fail(code, `${root} 缺少普通 package.json 文件或真实 src 目录`);
  }
  const manifest = await loadJson(packageFile, code);
  if (manifest?.name !== 'pm-skill' || typeof manifest.version !== 'string' || !VERSION_RE.test(manifest.version)) {
    fail(code, `${root} 不是有效的 pm-skill：package.name 或 version 无效`);
  }
  for (const relative of ['SKILL.md', path.join('src', 'project-cli.js')]) {
    const file = path.join(root, relative);
    let stat;
    try {
      stat = await lstat(file);
    } catch {
      fail(code, `${root} 不是有效的 pm-skill：缺少 ${relative}`);
    }
    if (!stat.isFile()) fail(code, `${root} 不是有效的 pm-skill：${relative} 不是文件`);
  }
  return manifest;
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

async function sourceInfo() {
  const script = await realpath(fileURLToPath(import.meta.url));
  const root = path.dirname(path.dirname(script));
  const manifest = await validateSkill(root, 'INVALID_SOURCE');
  return { root, version: manifest.version };
}

async function rejectLinkedParents(home, parent) {
  const relative = path.relative(home, parent);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    fail('OUTSIDE_HOME', `目标父目录越出用户主目录：${parent}`);
  }
  let cursor = home;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    try {
      const stat = await lstat(cursor);
      if (stat.isSymbolicLink()) fail('LINKED_PARENT', `拒绝使用链接父目录：${cursor}`);
      if (!stat.isDirectory()) fail('INVALID_PARENT', `父路径不是目录：${cursor}`);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
  }
}

async function targetState(target, source) {
  let stat;
  try {
    stat = await lstat(target);
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'missing' };
    throw error;
  }

  if (stat.isSymbolicLink()) {
    let raw;
    try {
      raw = await readlink(target);
    } catch (error) {
      fail('IO_ERROR', `无法读取链接 ${target}：${error.message}`);
    }
    const linkTarget = path.resolve(path.dirname(target), raw);
    try {
      const resolved = await realpath(target);
      return samePath(resolved, source)
        ? { status: 'linked', linkTarget }
        : { status: 'foreign', linkTarget: resolved };
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return { status: 'broken', linkTarget };
      throw error;
    }
  }

  if (!stat.isDirectory()) return { status: 'conflict', kind: 'file' };
  let resolved;
  try {
    resolved = await realpath(target);
  } catch {
    return { status: 'conflict', kind: 'unreadable-directory' };
  }
  if (samePath(resolved, source)) return { status: 'source' };
  try {
    await validateSkill(target, 'FOREIGN_SKILL');
    return { status: 'independent' };
  } catch (error) {
    if (error instanceof CliError && error.code === 'FOREIGN_SKILL') {
      return { status: 'foreign', kind: 'directory' };
    }
    throw error;
  }
}

async function readRecord(paths) {
  let stat;
  try {
    stat = await lstat(paths.record);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    fail('INVALID_STATE', `管理记录不是普通文件：${paths.record}`);
  }
  const record = await loadJson(paths.record, 'INVALID_STATE');
  if (record?.format !== 1 || record.target !== paths.target
      || (record.backup !== null && record.backup !== paths.backup)) {
    fail('INVALID_STATE', `无效的共享记录：${paths.record}`);
  }
  return record;
}

async function describeHost(host, home, source) {
  const paths = hostPaths(home, host);
  const state = await targetState(paths.target, source);
  const record = await readRecord(paths);
  const managed = Boolean(
    record
    && record.host === host
    && samePath(record.target ?? '', paths.target)
    && samePath(record.source ?? '', source),
  );
  const hostDirectoryExists = await exists(paths.hostDirectory);
  const skillsDirectoryExists = await exists(paths.skillsDirectory);
  return {
    host,
    target: paths.target,
    status: state.status,
    ...(state.kind ? { kind: state.kind } : {}),
    ...(state.linkTarget ? { linkTarget: state.linkTarget } : {}),
    managed,
    discovery: {
      hostDirectoryExists,
      skillsDirectoryExists,
      hint: hostDirectoryExists
        ? (skillsDirectoryExists ? '宿主技能目录已发现' : '宿主目录已发现，技能目录尚未创建')
        : '未发现宿主目录；仍可按需安装',
    },
  };
}

async function containsPmDirectory(root) {
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.toLowerCase() === '.pm') return true;
      if (entry.isDirectory() && !entry.isSymbolicLink()) pending.push(path.join(current, entry.name));
    }
  }
  return false;
}

async function writeRecord(paths, record) {
  const temporary = `${paths.record}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(record)}\n`, { flag: 'wx' });
  try {
    await rename(temporary, paths.record);
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
}

async function validateInstall(paths, source, migrate) {
  const before = await targetState(paths.target, source);
  const priorRecord = await readRecord(paths);

  if (before.status === 'linked') {
    if (priorRecord && (priorRecord.format !== 1
        || !samePath(priorRecord.source, source)
        || !samePath(priorRecord.target, paths.target))) {
      fail('STATE_CONFLICT', `管理记录与当前链接不一致：${paths.record}`);
    }
    return { before, needsMigration: false };
  }
  if (before.status === 'source') fail('SOURCE_TARGET_CONFLICT', '目标就是源技能目录');
  if (before.status === 'conflict') fail('TARGET_CONFLICT', '目标是文件或其他不支持的对象');
  if (priorRecord) fail('STATE_CONFLICT', `存在未处理的管理记录：${paths.record}`);

  const needsMigration = ['independent', 'broken', 'foreign'].includes(before.status);
  if (needsMigration && !migrate) fail('MIGRATE_REQUIRED', `目标状态为 ${before.status}；明确传入 --migrate 才能接管`);
  if (before.status === 'foreign' && before.kind === 'directory') {
    fail('FOREIGN_TARGET', '已有目录不是有效的 pm-skill，拒绝迁移');
  }
  if (before.status === 'independent') {
    await validateSkill(paths.target, 'INVALID_MIGRATION');
    if (await containsPmDirectory(paths.target)) fail('PROJECT_DATA_FOUND', '旧技能目录包含 .pm，拒绝迁移');
  }
  if (await exists(paths.backup)) {
    fail('BACKUP_EXISTS', `迁移备份已存在，拒绝覆盖：${paths.backup}`);
  }
  return { before, needsMigration };
}

async function createManagedLink(host, paths, source, migrate) {
  const { before, needsMigration } = await validateInstall(paths, source, migrate);
  if (before.status === 'linked') return;

  await mkdir(paths.skillsDirectory, { recursive: true });
  await rejectLinkedParents(path.resolve(homedir()), path.dirname(paths.target));

  let moved = false;
  let linked = false;
  try {
    if (needsMigration) {
      await rename(paths.target, paths.backup);
      moved = true;
    }
    await symlink(source, paths.target, process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
    const verified = await targetState(paths.target, source);
    if (verified.status !== 'linked') fail('VERIFY_FAILED', '创建链接后核验失败');
    await writeRecord(paths, {
      format: 1,
      host,
      source,
      target: paths.target,
      backup: moved ? paths.backup : null,
    });
  } catch (error) {
    if (linked) await unlink(paths.target).catch(() => {});
    if (moved && !(await exists(paths.target))) await rename(paths.backup, paths.target).catch(() => {});
    throw error;
  }
}

async function validateRollback(host, paths, source) {
  const record = await readRecord(paths);
  if (!record || record.format !== 1 || record.host !== host
      || !samePath(record.source ?? '', source) || !samePath(record.target ?? '', paths.target)) {
    fail('NOT_MANAGED', '没有本工具针对当前源创建的可回滚链接');
  }
  const state = await targetState(paths.target, source);
  if (state.status !== 'linked') {
    fail('TARGET_CHANGED', '受管目标已不再指向当前源；为保留现场，未作修改');
  }
  if (record.backup && !(await exists(paths.backup))) {
    fail('BACKUP_MISSING', '迁移前对象缺失；为保留现场，未删除当前链接');
  }
  return record;
}

async function rollbackManaged(host, paths, source) {
  const record = await validateRollback(host, paths, source);
  await unlink(paths.target);
  let restored = false;
  try {
    if (record.backup) {
      await rename(paths.backup, paths.target);
      restored = true;
    }
    await unlink(paths.record);
  } catch (error) {
    if (restored) await rename(paths.target, paths.backup);
    if (!(await exists(paths.target))) {
      await symlink(source, paths.target, process.platform === 'win32' ? 'junction' : 'dir').catch(() => {});
    }
    throw error;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.command === 'help') {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  const source = await sourceInfo();
  const home = path.resolve(homedir());
  const selected = options.host ? [options.host] : HOST_NAMES;

  for (const host of selected) {
    const paths = hostPaths(home, host);
    if (!isInside(home, paths.target)) fail('OUTSIDE_HOME', `目标越出用户主目录：${paths.target}`);
    await rejectLinkedParents(home, path.dirname(paths.target));
    await rejectLinkedParents(home, paths.stateDirectory);
    if (samePath(source.root, paths.target)) continue;
    if (isInside(source.root, paths.target) || isInside(paths.target, source.root)) {
      fail('SOURCE_TARGET_CONFLICT', `源与目标不能互相包含：${source.root} / ${paths.target}`);
    }
  }

  if (options.command === 'doctor') {
    const hosts = [];
    for (const host of selected) hosts.push(await describeHost(host, home, source.root));
    print({ source: source.root, version: source.version, hosts });
    return;
  }

  const paths = hostPaths(home, options.host);
  const before = await describeHost(options.host, home, source.root);
  let action;
  if (options.command === 'install') {
    await validateInstall(paths, source.root, options.migrate);
    action = before.status === 'linked' ? 'none' : (before.status === 'missing' ? 'link' : 'migrate-and-link');
  } else {
    await validateRollback(options.host, paths, source.root);
    action = 'rollback';
  }
  if (options.write && action !== 'none') {
    // 同一宿主的安装与回滚互斥；取得锁后复核，不能以预览时的状态覆盖现有对象。
    await mkdir(paths.stateDirectory, { recursive: true, mode: 0o700 });
    await rejectLinkedParents(home, paths.stateDirectory);
    const lock = `${paths.record}.lock`;
    await mkdir(lock);
    try {
      await rejectLinkedParents(home, paths.skillsDirectory);
      if (action === 'rollback') await rollbackManaged(options.host, paths, source.root);
      else await createManagedLink(options.host, paths, source.root, options.migrate);
    } finally {
      await rmdir(lock);
    }
  }
  const after = options.write ? await describeHost(options.host, home, source.root) : before;
  print({
    source: source.root,
    version: source.version,
    hosts: [{ ...after, preview: !options.write, action }],
  });
}

main().catch((error) => {
  printError(error);
  process.exitCode = 1;
});
