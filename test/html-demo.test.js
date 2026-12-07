import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const demoPath = path.resolve(testDirectory, '../examples/readonly-demo.html');
const html = await readFile(demoPath, 'utf8');
const scenarioIds = ['S-READY', 'S-MISSING', 'S-EMPTY', 'S-CONFLICT', 'S-DISPLAY'];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countMatches(value, expression) {
  return [...value.matchAll(expression)].length;
}

function extractSection(document, id) {
  const escapedId = escapeRegExp(id);
  const expression = new RegExp(
    `<section\\b[^>]*\\bid=(?:"${escapedId}"|'${escapedId}')[^>]*>[\\s\\S]*?<\\/section>`,
    'i',
  );
  return document.match(expression)?.[0] ?? '';
}

function getAttribute(tag, name) {
  const escapedName = escapeRegExp(name);
  return tag.match(new RegExp(`\\b${escapedName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'))?.slice(1).find((value) => value !== undefined);
}

function stripStyle(document) {
  return document.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
}

function validateHtml(document) {
  const errors = [];
  const requireMatch = (condition, message) => {
    if (!condition) errors.push(message);
  };
  const requireText = (scope, text, message = `缺少文字：${text}`) => {
    requireMatch(scope.includes(text), message);
  };

  requireMatch(/^<!doctype html>/i.test(document.trimStart()), '缺少 HTML doctype');
  requireMatch(/<html\b[^>]*\blang="zh-CN"[^>]*>/i.test(document), 'html 必须使用 lang="zh-CN"');
  requireMatch(/<meta\b[^>]*\bcharset="utf-8"[^>]*>/i.test(document), '缺少 UTF-8 声明');
  requireMatch(/<meta\b[^>]*\bname="viewport"[^>]*\bcontent="[^"]*width=device-width[^"]*"[^>]*>/i.test(document), '缺少窄屏 viewport');
  requireMatch(/<title>[^<]+<\/title>/i.test(document), '缺少文档标题');
  requireMatch(countMatches(document, /<h1\b/gi) === 1, '页面必须恰有一个 h1');

  const ids = [...document.matchAll(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)].map((match) => match[1] ?? match[2]);
  requireMatch(new Set(ids).size === ids.length, '页面 ID 必须唯一');

  for (const id of scenarioIds) {
    const section = extractSection(document, id);
    requireMatch(section.length > 0, `${id} 必须是 section`);
    requireMatch(countMatches(document, new RegExp(`\\bid=(?:"${escapeRegExp(id)}"|'${escapeRegExp(id)}')`, 'gi')) === 1, `${id} 必须恰好出现一次`);
    requireMatch(/<h2\b[^>]*>/i.test(section), `${id} 必须有 h2 标题`);
  }

  const progressTags = [...document.matchAll(/<progress\b[^>]*>/gi)].map((match) => match[0]);
  const ready = extractSection(document, 'S-READY');
  requireMatch(progressTags.length === 1, '全页必须恰有一个原生 progress');
  requireMatch(countMatches(ready, /<progress\b/gi) === 1, '唯一 progress 必须位于 S-READY');
  if (progressTags.length === 1) {
    requireMatch(getAttribute(progressTags[0], 'value') === '2', 'S-READY progress value 必须为 2');
    requireMatch(getAttribute(progressTags[0], 'max') === '5', 'S-READY progress max 必须为 5');
    requireMatch(/aria-labelledby="ready-progress-label"/i.test(progressTags[0]), 'progress 必须有关联的可读标签');
  }
  requireText(ready, '40%', 'S-READY 必须显示 40%');
  requireText(ready, '2 点', 'S-READY 必须显示完成 2 点');
  requireText(ready, '5 点', 'S-READY 必须显示总量 5 点');
  requireText(ready, '父项仅汇总');
  requireText(ready, 'done／已完成');
  requireText(ready, '3 点');
  requireText(ready, 'cancelled／已取消');
  requireText(ready, '不计入');

  const missing = extractSection(document, 'S-MISSING');
  requireMatch(!/<progress\b/i.test(missing), 'S-MISSING 不得显示进度条');
  requireText(missing, '完整总量、完整完成量和完整百分比均不可用');
  requireText(missing, '完成 2 点／共 2 点');
  requireText(missing, '2/2 点');
  requireText(missing, '不是项目 100%');
  requireText(missing, 'SYN-MISSING-201');
  requireText(missing, 'SYN-MISSING-202');

  const empty = extractSection(document, 'S-EMPTY');
  requireMatch(!/<progress\b/i.test(empty), 'S-EMPTY 不得显示进度条');
  requireText(empty, '总量 0 点');
  requireText(empty, '完成 0 点');
  requireText(empty, '百分比不适用');
  requireMatch(!/(?:0|100)%/.test(empty), 'S-EMPTY 不得显示 0% 或 100%');

  const conflict = extractSection(document, 'S-CONFLICT');
  requireMatch(!/<progress\b/i.test(conflict), 'S-CONFLICT 不得显示进度条');
  requireText(conflict, '完整指标不可用');
  requireText(conflict, '不自动更改状态');
  requireText(conflict, '不自行改变任何任务状态');
  requireText(conflict, 'SYN-CONFLICT-301');
  requireText(conflict, 'SYN-CONFLICT-302');

  const display = extractSection(document, 'S-DISPLAY');
  requireMatch(!/<progress\b/i.test(display), 'S-DISPLAY 不得显示进度条');
  requireText(display, '中文超长标题示例');
  requireText(display, '验收条件</dt><dd>缺失');
  requireText(display, '依据</dt><dd>缺失');
  requireText(display, '普通文字标点示例');
  requireText(display, '页面数据不可用，未显示进度');
  requireText(display, '不是新的业务进度状态');

  for (const marker of ['SYNTHETIC', '合成演示', '非真实项目', '只读']) {
    requireText(document, marker, `缺少边界标记：${marker}`);
  }
  requireText(document, '不是用户对真实任务的估点批准');
  requireText(document, '不是任何真实验收结果');
  requireText(document, '项目概览');
  requireText(document, '展示范围');
  requireText(document, '分类计划树');
  requireText(document, '任务说明与详情示意');
  requireText(document, '验收条件');
  requireText(document, '依据');
  requireText(document, '来源 ID');
  requireText(document, '快照与能力边界');
  requireText(document, '不是实时监控');
  requireText(document, '任务执行器');
  requireText(document, '问题/风险台账不在本样稿范围内');
  requireText(document, '未显示台账不代表零问题或零风险');
  requireText(document, '不等于整个产品已经交付');

  requireMatch(countMatches(document, /id="pending-note"/gi) === 1, '最多只能有一个待确认事项区域');
  const pending = document.match(/<aside\b[^>]*id="pending-note"[^>]*>[\s\S]*?<\/aside>/i)?.[0] ?? '';
  requireText(pending, '不包含真实问题');
  requireText(pending, '不是真实提问');
  requireText(pending, '不收集答案');
  requireText(pending, '返回对话沟通');

  const forbiddenElements = ['script', 'form', 'input', 'textarea', 'select', 'option', 'button', 'link', 'base', 'iframe', 'frame', 'frameset', 'object', 'embed', 'img', 'picture', 'source', 'audio', 'video', 'track', 'canvas', 'svg'];
  for (const element of forbiddenElements) {
    requireMatch(!new RegExp(`<${element}\\b`, 'i').test(document), `禁止元素：${element}`);
  }
  requireMatch(!/<meta\b[^>]*http-equiv="refresh"/i.test(document), '禁止动态刷新');
  requireMatch(!/@import\b/i.test(document), '禁止 CSS @import');
  requireMatch(!/url\s*\(/i.test(document), '禁止 CSS 外部或 data URL');
  requireMatch(!/\b(?:src|action|formaction|poster|data)\s*=/i.test(stripStyle(document)), '禁止资源、提交或嵌入属性');

  const anchors = [...document.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi)];
  requireMatch(anchors.length > 0, '页面应提供本页锚点导航');
  for (const anchor of anchors) {
    const href = anchor[1] ?? anchor[2];
    requireMatch(/^#[A-Za-z][\w:.-]*$/.test(href), `链接必须是本页锚点：${href}`);
    requireMatch(ids.includes(href.slice(1)), `锚点目标不存在：${href}`);
  }

  const interactiveTags = [...document.matchAll(/<(a|details|summary)\b/gi)].length;
  requireMatch(interactiveTags > 0, '允许的只读原生交互应存在');
  requireMatch(/:focus-visible\b/.test(document), 'CSS 必须提供可见键盘焦点');
  requireMatch(/overflow-wrap:\s*anywhere/.test(document), 'CSS 必须允许长词换行');
  requireMatch(/@media\s*\(max-width:/.test(document), 'CSS 必须包含窄屏布局');
  requireMatch(!/\.scenario\s*\{[^}]*\bheight\s*:/is.test(document), '场景容器不得使用固定高度');

  const headings = [...document.matchAll(/<h([1-4])\b/gi)].map((match) => Number(match[1]));
  for (let index = 1; index < headings.length; index += 1) {
    requireMatch(headings[index] <= headings[index - 1] + 1, `标题层级从 h${headings[index - 1]} 跳到 h${headings[index]}`);
  }

  return errors;
}

async function validateMutation(name, mutate, expectedMessage) {
  const directory = await mkdtemp(path.join(tmpdir(), 'pm-html-demo-反例 空格-'));
  const copyPath = path.join(directory, 'readonly-demo.html');
  try {
    const mutated = mutate(html);
    assert.notEqual(mutated, html, `${name} 必须实际改变临时副本`);
    await writeFile(copyPath, mutated, 'utf8');
    const errors = validateHtml(await readFile(copyPath, 'utf8'));
    assert.ok(errors.some((message) => message.includes(expectedMessage)), `${name} 未被目标检查捕获：\n${errors.join('\n')}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('离线样稿满足冻结的静态契约', () => {
  assert.deepEqual(validateHtml(html), []);
});

test('反例：检查器拒绝错误的 READY 比例', async () => {
  await validateMutation(
    '错误 READY 比例',
    (source) => source.replace('<progress value="2" max="5"', '<progress value="4" max="5"'),
    'progress value 必须为 2',
  );
});

test('反例：检查器拒绝缺权重场景伪进度', async () => {
  await validateMutation(
    '缺权重伪进度',
    (source) => source.replace('</section>\n\n    <section class="scenario" id="S-EMPTY"', '<progress value="2" max="2">100%</progress>\n    </section>\n\n    <section class="scenario" id="S-EMPTY"'),
    '全页必须恰有一个原生 progress',
  );
});

test('反例：检查器拒绝越界外部资源', async () => {
  await validateMutation(
    '越界外部资源',
    (source) => source.replace('<a href="#top">返回页首</a>', '<a href="https://invalid.example/demo">返回页首</a>'),
    '链接必须是本页锚点',
  );
});
