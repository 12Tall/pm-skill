import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

// 守卫（Claude Code、Antigravity）按设计拒绝Windows；依赖其hooks生成的用例在Windows上跳过。
const GUARD_UNSUPPORTED = process.platform === "win32" ? "守卫按设计不支持Windows（hooks返回UNSUPPORTED_PLATFORM）" : false;

const repo = realpathSync.native(resolve('.'));
const cli = join(repo, 'src', 'host-check-cli.js');
const rolesCli = join(repo, 'src', 'roles-cli.js');
const claudeGuard = join(repo, 'hosts', 'claude-code', 'compaction-guard.js');
const antigravityGuard = join(repo, 'hosts', 'antigravity', 'compaction-guard.js');
const piGuard = join(repo, 'hosts', 'pi', 'compaction-guard.js');

function fixture(t, prefix = 'host-check-acceptance-') {
  const path = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return realpathSync.native(path);
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function runNode(script, args = [], options = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? repo,
    env: options.env ?? process.env,
    encoding: 'utf8',
    shell: false,
  });
  const jsonText = result.stdout.trim() || result.stderr.trim();
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    json: jsonText ? JSON.parse(jsonText) : null,
  };
}

function runCheck(project, host, options = {}) {
  return runNode(cli, ['check', '--project', project, '--host', host], options);
}

function guardHooks(script, project) {
  const result = runNode(script, ['hooks', '--project', project]);
  assert.equal(result.status, 0, result.stderr);
  return result.json;
}

function withoutAgyEnv(value) {
  const env = { ...process.env };
  delete env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
  if (value !== undefined) env.AGY_CLI_AUTO_COMPACT_OVERRIDE = value;
  return env;
}

function item(output, id) {
  const found = output.items.find((entry) => entry.id === id);
  assert.ok(found, `missing item ${id}`);
  return found;
}

function assertItem(output, id, status, file, fixIsNull) {
  const found = item(output, id);
  assert.equal(found.status, status, `${id} status`);
  assert.equal(found.file, file, `${id} file`);
  if (fixIsNull) {
    assert.equal(found.fix, null, `${id} fix`);
  } else {
    assert.notEqual(found.fix, null, `${id} fix`);
    assert.equal(found.fix.consent, 'user', `${id} consent`);
    assert.match(found.fix.doc, /^docs\/compaction-limit\.md#/u, `${id} doc`);
    assert.equal(typeof found.fix.command, 'string', `${id} command`);
    assert.ok(found.fix.command.length > 0, `${id} command is empty`);
  }
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

function replaceHookCommands(config, replacements) {
  const cloned = structuredClone(config);
  for (const groups of Object.values(cloned.hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks) {
        for (const [from, to] of replacements) {
          hook.command = hook.command.replace(shellQuote(from), shellQuote(to));
        }
      }
    }
  }
  return cloned;
}

function onlyHooks(config, names) {
  return {
    hooks: Object.fromEntries(names.map((name) => [name, config.hooks[name]])),
  };
}

function assertSuccessfulCheck(result, project, host) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.json.project, realpathSync.native(project));
  assert.equal(result.json.host, host);
}

function snapshotTree(root) {
  const result = new Map();
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const key = relative(root, path);
      const stats = statSync(path, { bigint: true });
      if (entry.isDirectory()) {
        result.set(`${key}/`, { type: 'directory', mtimeNs: stats.mtimeNs });
        visit(path);
      } else {
        result.set(key, {
          type: 'file',
          bytes: readFileSync(path),
          mtimeNs: stats.mtimeNs,
        });
      }
    }
  }
  visit(root);
  return result;
}

function assertSameTree(before, after) {
  assert.deepEqual([...after.keys()], [...before.keys()], 'tree entries changed');
  for (const [path, expected] of before) {
    const actual = after.get(path);
    assert.equal(actual.type, expected.type, `${path} type`);
    assert.equal(actual.mtimeNs, expected.mtimeNs, `${path} mtime`);
    if (expected.type === 'file') assert.deepEqual(actual.bytes, expected.bytes, `${path} bytes`);
  }
}

test('A1 H1: Claude 合并守卫配置，另一技能目录与不同 node 路径仍全部 ok', { skip: GUARD_UNSUPPORTED }, (t) => {
  const project = fixture(t);
  const expected = guardHooks(claudeGuard, project);
  const otherNode = join(project, 'bin', 'different-node');
  const otherGuard = join(project, 'another-skill', 'hosts', 'claude-code', 'compaction-guard.js');
  mkdirSync(dirname(otherNode), { recursive: true });
  mkdirSync(dirname(otherGuard), { recursive: true });
  symlinkSync(process.execPath, otherNode);
  copyFileSync(claudeGuard, otherGuard);
  chmodSync(otherGuard, 0o755);

  const moved = replaceHookCommands(expected, [
    [process.execPath, otherNode],
    [claudeGuard, otherGuard],
  ]);
  writeJson(join(project, '.claude', 'settings.json'), onlyHooks(moved, ['PreCompact', 'Stop']));
  writeJson(join(project, '.claude', 'settings.local.json'), {
    env: expected.env,
    ...onlyHooks(moved, ['SessionStart']),
  });

  const result = runCheck(project, 'claude-code');
  assertSuccessfulCheck(result, project, 'claude-code');
  assert.equal(result.json.ok, true);
  assertItem(result.json, 'trigger70', 'ok', join(project, '.claude', 'settings.local.json'), true);
  assertItem(result.json, 'hook.PreCompact', 'ok', join(project, '.claude', 'settings.local.json'), true);
  assertItem(result.json, 'hook.Stop', 'ok', join(project, '.claude', 'settings.local.json'), true);
  assertItem(result.json, 'hook.SessionStart', 'ok', join(project, '.claude', 'settings.local.json'), true);
});

test('A2 H2: Claude 缺失、不同阈值、matcher 与 onFailure 精确分类', { skip: GUARD_UNSUPPORTED }, (t) => {
  const empty = fixture(t, 'host-check-empty-');
  let result = runCheck(empty, 'claude-code');
  assertSuccessfulCheck(result, empty, 'claude-code');
  assert.equal(result.json.ok, false);
  assertItem(result.json, 'trigger70', 'missing', join(empty, '.claude', 'settings.local.json'), false);
  for (const id of ['hook.PreCompact', 'hook.Stop', 'hook.SessionStart']) {
    assertItem(result.json, id, 'missing', join(empty, '.claude', 'settings.json'), false);
  }

  const different = fixture(t, 'host-check-different-');
  const config = guardHooks(claudeGuard, different);
  config.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = '50';
  config.hooks.SessionStart[0].matcher = 'startup';
  delete config.hooks.PreCompact[0].hooks[0].onFailure;
  writeJson(join(different, '.claude', 'settings.local.json'), config);
  result = runCheck(different, 'claude-code');
  assertSuccessfulCheck(result, different, 'claude-code');
  assertItem(result.json, 'trigger70', 'different', join(different, '.claude', 'settings.local.json'), false);
  assertItem(result.json, 'hook.PreCompact', 'different', join(different, '.claude', 'settings.local.json'), false);
  assertItem(result.json, 'hook.Stop', 'ok', join(different, '.claude', 'settings.local.json'), true);
  assertItem(result.json, 'hook.SessionStart', 'different', join(different, '.claude', 'settings.local.json'), false);

  const hooksMissing = fixture(t, 'host-check-hooks-missing-');
  writeJson(join(hooksMissing, '.claude', 'settings.local.json'), {
    env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '70' },
  });
  result = runCheck(hooksMissing, 'claude-code');
  assertSuccessfulCheck(result, hooksMissing, 'claude-code');
  assertItem(result.json, 'trigger70', 'ok', join(hooksMissing, '.claude', 'settings.local.json'), true);
  for (const id of ['hook.PreCompact', 'hook.Stop', 'hook.SessionStart']) {
    assertItem(result.json, id, 'missing', join(hooksMissing, '.claude', 'settings.local.json'), false);
  }
});

test('A3 H3: Claude local 优先、损坏 JSON 为 unknown、相对 project 返回 realpath', { skip: GUARD_UNSUPPORTED }, (t) => {
  const project = fixture(t);
  const config = guardHooks(claudeGuard, project);
  writeJson(join(project, '.claude', 'settings.json'), config);
  writeJson(join(project, '.claude', 'settings.local.json'), {
    env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50' },
    hooks: { Stop: config.hooks.Stop },
  });
  let result = runCheck(basename(project), 'claude-code', { cwd: dirname(project) });
  assertSuccessfulCheck(result, project, 'claude-code');
  assertItem(result.json, 'trigger70', 'different', join(project, '.claude', 'settings.local.json'), false);
  assertItem(result.json, 'hook.PreCompact', 'ok', join(project, '.claude', 'settings.local.json'), true);
  assertItem(result.json, 'hook.Stop', 'ok', join(project, '.claude', 'settings.local.json'), true);
  assertItem(result.json, 'hook.SessionStart', 'ok', join(project, '.claude', 'settings.local.json'), true);

  writeFileSync(join(project, '.claude', 'settings.local.json'), '{ malformed');
  result = runCheck(project, 'claude-code');
  assertSuccessfulCheck(result, project, 'claude-code');
  for (const id of ['trigger70', 'hook.PreCompact', 'hook.Stop', 'hook.SessionStart']) {
    assertItem(result.json, id, 'unknown', join(project, '.claude', 'settings.local.json'), false);
    assert.match(item(result.json, id).detail, /settings\.local\.json/u);
  }
});

test('A4 H4: Antigravity 钩子与启动环境分别判定 ok、missing、different、unknown', { skip: GUARD_UNSUPPORTED }, (t) => {
  const project = fixture(t);
  writeJson(join(project, '.agents', 'hooks.json'), guardHooks(antigravityGuard, project));
  let result = runCheck(project, 'antigravity', { env: withoutAgyEnv('70%') });
  assertSuccessfulCheck(result, project, 'antigravity');
  assert.equal(result.json.ok, true);
  assertItem(result.json, 'hook.PreInvocation', 'ok', join(project, '.agents', 'hooks.json'), true);
  assertItem(result.json, 'trigger70', 'ok', 'environment:AGY_CLI_AUTO_COMPACT_OVERRIDE', true);

  writeJson(join(project, '.agents', 'hooks.json'), {});
  result = runCheck(project, 'antigravity', { env: withoutAgyEnv() });
  assertSuccessfulCheck(result, project, 'antigravity');
  assertItem(result.json, 'hook.PreInvocation', 'missing', join(project, '.agents', 'hooks.json'), false);
  assertItem(result.json, 'trigger70', 'unknown', 'environment:AGY_CLI_AUTO_COMPACT_OVERRIDE', false);

  const wrongGuard = join(project, 'other', 'hosts', 'antigravity', 'compaction-guard.js');
  const wrongConfig = guardHooks(antigravityGuard, project);
  wrongConfig['pm-compaction-limit'].PreInvocation[0].command =
    wrongConfig['pm-compaction-limit'].PreInvocation[0].command.replace(shellQuote(antigravityGuard), shellQuote(wrongGuard));
  writeJson(join(project, '.agents', 'hooks.json'), wrongConfig);
  result = runCheck(project, 'antigravity', { env: withoutAgyEnv('50%') });
  assertSuccessfulCheck(result, project, 'antigravity');
  assertItem(result.json, 'hook.PreInvocation', 'different', join(project, '.agents', 'hooks.json'), false);
  assertItem(result.json, 'trigger70', 'different', 'environment:AGY_CLI_AUTO_COMPACT_OVERRIDE', false);
});

test('A5 H5: pi 检查扩展、70%设置、MCP与bootstrap', (t) => {
  const project = fixture(t);
  const settings = join(project, '.pi', 'settings.json');
  const mcp = join(project, '.pi', 'mcp.json');
  const agents = join(project, 'AGENTS.md');
  writeJson(settings, {
    extensions: [piGuard],
    compaction: { modelOverrides: { 'a/b': { reserveTokens: 10 } } },
  });
  writeJson(mcp, {
    mcpServers: { 'pm-skill': { command: process.execPath, args: [join(repo, 'src/mcp-server.js')] } },
  });
  const bootstrap = '<!-- pm-skill:bootstrap v1 begin -->\n## pm-skill 项目接入\n\n' +
    '| 时机 | 约定 |\n| --- | --- |\n' +
    '| 每次新会话 | 使用已登记的`pm-skill`技能与`pm-skill` MCP服务。 |\n' +
    '| 加载顺序 | 调用`pm_roles`→`pm_caps`→`pm_cap`→`pm_call`。 |\n' +
    '| 项目参数 | 以本仓库根目录为`--project`，执行加载检查与原话保存（M1–M7）。 |\n' +
    '| 上下文 | 遵守70%压缩与5次上限（以`host.enforcement-check`核实）；`/pm-checkpoint`保存现场。 |\n' +
    '| 新session | 使用`/pm-restore`载入现场。 |\n' +
    '| 缺失处理 | 技能或MCP缺失时报告原因，不擅自建档、改配置或写宿主设置。 |\n' +
    '<!-- pm-skill:bootstrap v1 end -->\n';
  writeFileSync(agents, bootstrap);
  let result = runCheck(project, 'pi');
  assertSuccessfulCheck(result, project, 'pi');
  assertItem(result.json, 'extension', 'ok', settings, true);
  assertItem(result.json, 'trigger70', 'unknown', settings, false);
  assertItem(result.json, 'mcp', 'ok', mcp, true);
  assertItem(result.json, 'bootstrap', 'ok', agents, true);
  assert.match(item(result.json, 'trigger70').fix.command, /project-setup\.js/u);
  assert.match(item(result.json, 'trigger70').fix.command, /--write/u);

  writeJson(settings, { extensions: [], compaction: { enabled: false } });
  rmSync(mcp);
  rmSync(agents);
  result = runCheck(project, 'pi');
  assertSuccessfulCheck(result, project, 'pi');
  assertItem(result.json, 'extension', 'missing', settings, false);
  assertItem(result.json, 'trigger70', 'different', settings, false);
  assertItem(result.json, 'mcp', 'missing', mcp, false);
  assertItem(result.json, 'bootstrap', 'missing', agents, false);

  const absent = join(project, 'absent-skill', 'hosts', 'pi', 'compaction-guard.js');
  writeJson(settings, { extensions: [absent] });
  result = runCheck(project, 'pi');
  assertSuccessfulCheck(result, project, 'pi');
  assertItem(result.json, 'extension', 'different', settings, false);
  assertItem(result.json, 'trigger70', 'missing', settings, false);
});

test('A6 H6: 三宿主检查只读，文件字节和 mtime 不变且不创建文件', (t) => {
  const project = fixture(t);
  // Windows 上守卫按设计不生成配置：写入占位配置，仍验证三宿主检查都只读。
  writeJson(join(project, '.claude', 'settings.local.json'), GUARD_UNSUPPORTED ? { hooks: {} } : guardHooks(claudeGuard, project));
  writeJson(join(project, '.agents', 'hooks.json'), GUARD_UNSUPPORTED ? { 'pm-compaction-limit': {} } : guardHooks(antigravityGuard, project));
  writeJson(join(project, '.pi', 'settings.json'), { extensions: [piGuard] });
  const before = snapshotTree(project);

  const claude = runCheck(project, 'claude-code');
  const antigravity = runCheck(project, 'antigravity', { env: withoutAgyEnv('70%') });
  const pi = runCheck(project, 'pi');
  assert.equal(claude.status, 0, claude.stderr);
  assert.equal(antigravity.status, 0, antigravity.stderr);
  assert.equal(pi.status, 0, pi.stderr);

  assertSameTree(before, snapshotTree(project));
});

test('A7 H7: CLI 错误/help、能力卡、加载步骤、角色卡、文档与 S1 预算符合合同', (t) => {
  const project = fixture(t);
  const invalidCases = [
    ['check', '--project', project],
    ['check', '--host', 'pi'],
    ['check', '--project', project, '--host', 'other'],
    ['check', '--project', project, '--project', project, '--host', 'pi'],
    ['check', '--project', project, '--host', 'pi', '--host', 'pi'],
    ['check', '--project', project, '--host', 'pi', '--unknown', 'x'],
  ];
  for (const args of invalidCases) {
    const result = runNode(cli, args);
    assert.equal(result.status, 1, `${args.join(' ')}\n${result.stderr}`);
    assert.equal(result.json.error.code, 'INVALID_ARGUMENT');
  }

  const help = runNode(cli, ['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.json.commands.check, 'check --project ROOT --host claude-code|pi|antigravity');

  const cap = runNode(rolesCli, ['cap', '--id', 'host.enforcement-check']);
  assert.equal(cap.status, 0, cap.stderr);
  assert.deepEqual(
    {
      id: cap.json.id,
      role: cap.json.role,
      effect: cap.json.effect,
      consent: cap.json.consent,
      runFile: cap.json.run.includes('/src/host-check-cli.js'),
      runArgs: cap.json.run.endsWith('check --project ROOT --host claude-code|pi|antigravity'),
      doc: cap.json.doc.endsWith('/docs/compaction-limit.md'),
    },
    {
      id: 'host.enforcement-check',
      role: 'dispatch',
      effect: 'read',
      consent: 'none',
      runFile: true,
      runArgs: true,
      doc: true,
    },
  );

  const capabilities = readFileSync(join(repo, 'src', 'capabilities.js'), 'utf8');
  assert.match(capabilities, /cap\("host\.enforcement-check",\s*"dispatch"/u);
  const skill = readFileSync(join(repo, 'SKILL.md'), 'utf8');
  assert.match(skill, /\| 6 \| `host\.enforcement-check` \| 缺失则报告，逐项请用户同意后安装 \|/u);
  assert.match(skill, /3–6失败则说明原因后继续/u);
  const mandatoryMarker = '<!-- pm-skill:mandatory v1 begin -->';
  assert.ok(skill.includes(mandatoryMarker));
  assert.ok([...skill.slice(0, skill.indexOf(mandatoryMarker))].length <= 2600, 'S1 exceeds 2600 code points');

  const role = readFileSync(join(repo, 'roles', 'dispatch.md'), 'utf8');
  assert.match(role, /host\.enforcement-check/u);
  assert.match(role, /用户同意才安装/u);
  const docs = readFileSync(join(repo, 'docs', 'compaction-limit.md'), 'utf8');
  assert.match(docs, /## 检查是否已启用/u);
  for (const status of ['ok', 'missing', 'different', 'unknown']) assert.ok(docs.includes(`| \`${status}\` |`));
  assert.match(docs, /用户逐项同意后才安装/u);
});

test('A8 H8: pi 自动扩展仅扫描受支持且未超大的文件，并区分不存在目标', (t) => {
  const project = fixture(t);
  const extensionsDir = join(project, '.pi', 'extensions');
  const settings = join(project, '.pi', 'settings.json');
  mkdirSync(extensionsDir, { recursive: true });
  writeJson(settings, { extensions: [] });

  writeFileSync(join(extensionsDir, 'guard.js'), `import ${JSON.stringify(piGuard)};\n`);
  let result = runCheck(project, 'pi');
  assertSuccessfulCheck(result, project, 'pi');
  assertItem(result.json, 'extension', 'ok', join(extensionsDir, 'guard.js'), true);
  assertItem(result.json, 'trigger70', 'missing', settings, false);

  rmSync(join(extensionsDir, 'guard.js'));
  const absent = join(project, 'missing-skill', 'hosts', 'pi', 'compaction-guard.js');
  writeFileSync(join(extensionsDir, 'guard.mjs'), `export * from ${JSON.stringify(absent)};\n`);
  result = runCheck(project, 'pi');
  assertSuccessfulCheck(result, project, 'pi');
  assertItem(result.json, 'extension', 'different', settings, false);

  rmSync(join(extensionsDir, 'guard.mjs'));
  writeFileSync(join(extensionsDir, 'ignored.txt'), `import ${JSON.stringify(piGuard)};\n`);
  result = runCheck(project, 'pi');
  assertSuccessfulCheck(result, project, 'pi');
  assertItem(result.json, 'extension', 'missing', settings, false);

  writeFileSync(join(extensionsDir, 'oversized.ts'), `${' '.repeat(5 * 1024 * 1024)}\nimport ${JSON.stringify(piGuard)};\n`);
  result = runCheck(project, 'pi');
  assertSuccessfulCheck(result, project, 'pi');
  assertItem(result.json, 'extension', 'missing', settings, false);
});
