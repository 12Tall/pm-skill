import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.resolve(TEST_DIR, '../examples/readonly-demo.html');
const SCENE_IDS = ['S-READY', 'S-MISSING', 'S-EMPTY', 'S-CONFLICT', 'S-DISPLAY'];
const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);
const BLOCK_ELEMENTS = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'details', 'div', 'dl', 'dt',
  'figcaption', 'figure', 'footer', 'header', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'li', 'main', 'nav', 'p', 'section', 'summary', 'table', 'td', 'th', 'tr', 'ul', 'ol',
]);

class ValidationError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'ValidationError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new ValidationError(code, message);
}

function decodeEntities(value) {
  const named = new Map([
    ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"],
    ['nbsp', ' '], ['colon', ':'], ['sol', '/'], ['percnt', '%'], ['num', '#'],
  ]);
  return value.replace(/&(#(?:x[0-9a-f]+|\d+)|[a-z][a-z0-9]+);?/gi, (match, entity) => {
    if (entity[0] === '#') {
      const hex = entity[1]?.toLowerCase() === 'x';
      const digits = entity.slice(hex ? 2 : 1);
      const codePoint = Number.parseInt(digits, hex ? 16 : 10);
      return Number.isSafeInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match;
    }
    return named.get(entity.toLowerCase()) ?? match;
  });
}

function findTagEnd(source, start) {
  let quote = null;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (character === quote) quote = null;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '>') {
      return index;
    }
  }
  return -1;
}

function parseAttributes(fragment) {
  const attributes = [];
  let index = 0;
  while (index < fragment.length) {
    while (/\s/.test(fragment[index] ?? '')) index += 1;
    if (index >= fragment.length || fragment[index] === '/') break;

    const nameStart = index;
    while (index < fragment.length && !/[\s=/>]/.test(fragment[index])) index += 1;
    const rawName = fragment.slice(nameStart, index);
    if (!rawName) fail('HTML_PARSE', `无法解析属性：${fragment.slice(index, index + 30)}`);

    while (/\s/.test(fragment[index] ?? '')) index += 1;
    let rawValue = '';
    if (fragment[index] === '=') {
      index += 1;
      while (/\s/.test(fragment[index] ?? '')) index += 1;
      const quote = fragment[index];
      if (quote === '"' || quote === "'") {
        index += 1;
        const valueStart = index;
        while (index < fragment.length && fragment[index] !== quote) index += 1;
        if (index >= fragment.length) fail('HTML_PARSE', `属性 ${rawName} 的引号未闭合`);
        rawValue = fragment.slice(valueStart, index);
        index += 1;
      } else {
        const valueStart = index;
        while (index < fragment.length && !/[\s>]/.test(fragment[index])) index += 1;
        rawValue = fragment.slice(valueStart, index);
      }
    }
    attributes.push({ name: rawName.toLowerCase(), value: decodeEntities(rawValue) });
  }
  return attributes;
}

function parseHtml(source) {
  if (source.includes('\0')) fail('HTML_PARSE', 'HTML 含 NUL 字符');
  const root = { type: 'root', children: [], parent: null, start: 0, end: source.length };
  const stack = [root];
  const elements = [];
  let index = 0;

  const appendText = (raw, start, end) => {
    if (!raw) return;
    stack.at(-1).children.push({
      type: 'text',
      text: decodeEntities(raw),
      raw,
      parent: stack.at(-1),
      start,
      end,
    });
  };

  while (index < source.length) {
    const opening = source.indexOf('<', index);
    if (opening === -1) {
      appendText(source.slice(index), index, source.length);
      break;
    }
    appendText(source.slice(index, opening), index, opening);

    if (source.startsWith('<!--', opening)) {
      const end = source.indexOf('-->', opening + 4);
      if (end === -1) fail('HTML_PARSE', 'HTML 注释未闭合');
      index = end + 3;
      continue;
    }
    if (/^<!doctype\b/i.test(source.slice(opening))) {
      const end = source.indexOf('>', opening + 2);
      if (end === -1) fail('HTML_PARSE', 'DOCTYPE 未闭合');
      index = end + 1;
      continue;
    }
    if (source.startsWith('<!', opening) || source.startsWith('<?', opening)) {
      fail('HTML_PARSE', '存在不支持的声明或处理指令');
    }

    const tagEnd = findTagEnd(source, opening + 1);
    if (tagEnd === -1) fail('HTML_PARSE', '标签未闭合');
    const rawTag = source.slice(opening + 1, tagEnd);
    const closingMatch = rawTag.match(/^\s*\/\s*([^\s>]+)/);
    if (closingMatch) {
      const tag = closingMatch[1].toLowerCase();
      const matchingIndex = stack.findLastIndex((node) => node.type === 'element' && node.tag === tag);
      if (matchingIndex === -1) fail('HTML_PARSE', `多余的结束标签 </${tag}>`);
      for (let cursor = stack.length - 1; cursor >= matchingIndex; cursor -= 1) {
        stack[cursor].closeStart = opening;
        stack[cursor].end = tagEnd + 1;
      }
      stack.length = matchingIndex;
      index = tagEnd + 1;
      continue;
    }

    const openMatch = rawTag.match(/^\s*([^\s/>]+)/);
    if (!openMatch) fail('HTML_PARSE', `无法解析标签：<${rawTag}>`);
    const tag = openMatch[1].toLowerCase();
    const attributeFragment = rawTag.slice(openMatch[0].length);
    const attributes = parseAttributes(attributeFragment);
    const attributeMap = new Map();
    for (const attribute of attributes) {
      if (attributeMap.has(attribute.name)) fail('HTML_PARSE', `<${tag}> 重复属性 ${attribute.name}`);
      attributeMap.set(attribute.name, attribute.value);
    }
    const node = {
      type: 'element', tag, attributes, attributeMap, children: [], parent: stack.at(-1),
      start: opening, openEnd: tagEnd + 1, closeStart: tagEnd + 1, end: tagEnd + 1,
    };
    stack.at(-1).children.push(node);
    elements.push(node);
    const selfClosing = /\/\s*$/.test(rawTag) || VOID_ELEMENTS.has(tag);
    if (!selfClosing) stack.push(node);
    index = tagEnd + 1;
  }

  for (const node of stack.slice(1)) {
    node.closeStart = source.length;
    node.end = source.length;
  }
  return { source, root, elements };
}

function textContent(node) {
  if (node.type === 'text') return node.text;
  return node.children.map(textContent).join(' ').replace(/\s+/g, ' ').trim();
}

function descendants(node, predicate = () => true) {
  const result = [];
  const visit = (current) => {
    if (current.type !== 'element') return;
    if (predicate(current)) result.push(current);
    for (const child of current.children) visit(child);
  };
  for (const child of node.children ?? []) visit(child);
  return result;
}

function byId(document, id) {
  return document.elements.filter((element) => element.attributeMap.get('id') === id);
}

function requireMatch(text, expression, code, message) {
  if (!expression.test(text)) fail(code, message);
}

function textBlocks(node) {
  return [node, ...descendants(node)].filter((element) => BLOCK_ELEMENTS.has(element.tag)).map(textContent);
}

function assertNoAffirmativePercentages(scene, code) {
  for (const block of textBlocks(scene)) {
    if (!/\d+(?:\.\d+)?\s*[%％]/.test(block)) continue;
    if (!/(?:不(?:显示|是|等于|代表|适用|可用|应|得|能|作为|冒充|计算)|不可|禁止|避免|不能|并非|未提供|无完整)/.test(block)) {
      fail(code, `发现未被否定说明限定的百分比：${block}`);
    }
  }
}

function getScene(document, id) {
  const matches = byId(document, id);
  if (matches.length !== 1 || matches[0].tag !== 'section') {
    fail('SCENE_STRUCTURE', `${id} 必须恰好对应一个 section`);
  }
  return matches[0];
}

function assertSourceSafety(document) {
  const externalResourceTags = new Set([
    'img', 'picture', 'source', 'track', 'audio', 'video', 'iframe', 'frame', 'frameset',
    'object', 'embed', 'applet', 'link', 'base', 'svg', 'math', 'canvas',
  ]);
  const formTags = new Set([
    'form', 'input', 'button', 'select', 'textarea', 'option', 'optgroup', 'fieldset',
    'output', 'datalist', 'keygen',
  ]);
  const urlAttributes = new Set([
    'src', 'srcset', 'action', 'formaction', 'poster', 'data', 'cite', 'background',
    'manifest', 'profile', 'ping', 'longdesc', 'usemap', 'codebase', 'archive', 'classid',
  ]);
  const ids = new Map();
  const links = [];

  for (const element of document.elements) {
    if (externalResourceTags.has(element.tag)) {
      fail('EXTERNAL_RESOURCE', `禁止外部资源、媒体或嵌入元素 <${element.tag}>`);
    }
    if (element.tag === 'script') fail('EXECUTABLE_CONTENT', '禁止 script 元素');
    if (formTags.has(element.tag)) fail('READONLY_BOUNDARY', `禁止表单或控件 <${element.tag}>`);

    const id = element.attributeMap.get('id');
    if (id !== undefined) {
      if (!id.trim()) fail('DUPLICATE_ID', 'ID 不得为空');
      if (ids.has(id)) fail('DUPLICATE_ID', `重复 ID：${id}`);
      ids.set(id, element);
    }

    for (const { name, value } of element.attributes) {
      const normalizedValue = value.trim();
      if (/^on/i.test(name)) fail('EXECUTABLE_CONTENT', `禁止事件属性 ${name}`);
      if (name === 'srcdoc') fail('EXECUTABLE_CONTENT', '禁止 srcdoc');
      if (name === 'contenteditable') fail('READONLY_BOUNDARY', '禁止 contenteditable');
      if (name === 'download') fail('READONLY_BOUNDARY', '禁止下载属性');
      if (/^(?:javascript|vbscript|data)\s*:/i.test(normalizedValue)) {
        fail('EXECUTABLE_CONTENT', `属性 ${name} 含可执行或内嵌 URL scheme`);
      }
      if (urlAttributes.has(name) || /:href$/.test(name)) {
        fail('EXTERNAL_RESOURCE', `禁止 URL 属性 ${name}`);
      }
      if (name === 'href') {
        if (element.tag !== 'a' || !/^#[^#\s]+$/.test(normalizedValue)) {
          fail('LINK_TARGET', `href 只能是非空本页锚点：${normalizedValue}`);
        }
        links.push(normalizedValue.slice(1));
      }
      if (name === 'style' && /@import|url\s*\(|expression\s*\(|behavior\s*:|-moz-binding/i.test(value)) {
        fail('EXTERNAL_RESOURCE', '内联 style 含资源加载或可执行构造');
      }
    }

    if (element.tag === 'meta' && /refresh/i.test(element.attributeMap.get('http-equiv') ?? '')) {
      fail('REFRESH_FORBIDDEN', '禁止 meta refresh');
    }
  }

  const css = document.elements.filter((element) => element.tag === 'style').map(textContent).join('\n');
  if (/@import|url\s*\(|expression\s*\(|behavior\s*:|-moz-binding/i.test(css)) {
    fail('EXTERNAL_RESOURCE', 'CSS 含资源加载或可执行构造');
  }
  if (/(?:^|[;{])\s*(?:width|min-width)\s*:\s*\d{3,}px/i.test(css)) {
    fail('RESPONSIVE_SOURCE', '页面依赖固定大宽度');
  }
  for (const target of links) {
    if (!ids.has(target)) fail('LINK_TARGET', `本页锚点不存在：#${target}`);
  }
}

function assertDocumentSemantics(document) {
  const html = document.elements.filter((element) => element.tag === 'html');
  if (html.length !== 1 || html[0].attributeMap.get('lang')?.toLowerCase() !== 'zh-cn') {
    fail('DOCUMENT_METADATA', '必须有唯一 html lang="zh-CN"');
  }
  const hasCharset = document.elements.some((element) =>
    element.tag === 'meta' && element.attributeMap.get('charset')?.toLowerCase() === 'utf-8');
  if (!hasCharset) fail('DOCUMENT_METADATA', '缺少 UTF-8 charset');
  const viewport = document.elements.find((element) =>
    element.tag === 'meta' && element.attributeMap.get('name')?.toLowerCase() === 'viewport');
  if (!viewport || !/width\s*=\s*device-width/i.test(viewport.attributeMap.get('content') ?? '')) {
    fail('DOCUMENT_METADATA', '缺少适合窄屏的 viewport');
  }
  const titles = document.elements.filter((element) => element.tag === 'title');
  if (titles.length !== 1 || !textContent(titles[0])) fail('DOCUMENT_METADATA', '缺少非空 title');

  for (const id of SCENE_IDS) {
    const scene = getScene(document, id);
    if (descendants(scene, (element) => /^h[1-6]$/.test(element.tag)).length === 0) {
      fail('SCENE_STRUCTURE', `${id} 缺少标题`);
    }
  }

  const headings = document.elements.filter((element) => /^h[1-6]$/.test(element.tag));
  if (headings.filter((heading) => heading.tag === 'h1').length !== 1) {
    fail('HEADING_STRUCTURE', '必须恰有一个 h1');
  }
  for (let index = 1; index < headings.length; index += 1) {
    const previous = Number(headings[index - 1].tag[1]);
    const current = Number(headings[index].tag[1]);
    if (current > previous + 1) fail('HEADING_STRUCTURE', '标题层级发生跳级');
  }

  const css = document.elements.filter((element) => element.tag === 'style').map(textContent).join('\n');
  if (!/:focus(?:-visible)?\b/i.test(css) || !/outline\s*:/i.test(css)) {
    fail('FOCUS_SOURCE', '缺少可见焦点样式的源码证据');
  }
  if (!/(?:overflow-wrap|word-break)\s*:/i.test(css)) {
    fail('WRAP_SOURCE', '缺少长词或中文换行规则');
  }
}

function assertReady(document) {
  const scene = getScene(document, 'S-READY');
  const text = textContent(scene);
  requireMatch(text, /父项[^。；]{0,40}(?:仅汇总|不另计|不计点)/, 'READY_CONTENT', '未说明父项仅汇总');
  requireMatch(text, /(?:已完成|done)[^。；]{0,50}2\s*点|2\s*点[^。；]{0,50}(?:已完成|done)/i,
    'READY_CONTENT', '未展示 2 点 done 叶子');
  requireMatch(text, /(?:计划中|planned)[^。；]{0,50}3\s*点|3\s*点[^。；]{0,50}(?:计划中|planned)/i,
    'READY_CONTENT', '未展示 3 点 planned 叶子');
  requireMatch(text, /(?:已取消|cancelled)[^。；]{0,60}(?:不计入|排除)|(?:不计入|排除)[^。；]{0,60}(?:已取消|cancelled)/i,
    'READY_CONTENT', '未说明 cancelled 叶子排除');
  requireMatch(text, /(?:已完成|完成量)[^。；]{0,30}2\s*点/, 'READY_CONTENT', '未展示完成 2 点');
  requireMatch(text, /(?:总量|纳入总量|共)[^。；]{0,30}5\s*点/, 'READY_CONTENT', '未展示总量 5 点');
  requireMatch(text, /40\s*[%％]/, 'READY_CONTENT', '未展示 40%');

  const allProgress = document.elements.filter((element) => element.tag === 'progress');
  const sceneProgress = descendants(scene, (element) => element.tag === 'progress');
  if (allProgress.length !== 1 || sceneProgress.length !== 1) {
    fail('READY_PROGRESS_COUNT', '全页只能在 S-READY 有一个原生 progress');
  }
  const progress = sceneProgress[0];
  if (Number(progress.attributeMap.get('value')) !== 2 || Number(progress.attributeMap.get('max')) !== 5) {
    fail('READY_PROGRESS_ARITHMETIC', 'ready progress 必须是 value=2、max=5');
  }
  if (!/(?:40\s*[%％]|完成[^。；]{0,20}2[^。；]{0,20}5)/.test(textContent(progress.parent))) {
    fail('READY_PROGRESS_LABEL', 'progress 缺少可读的 2/5 或 40% 标签');
  }
}

function assertMissing(document) {
  const scene = getScene(document, 'S-MISSING');
  const text = textContent(scene);
  if (descendants(scene, (element) => element.tag === 'progress').length !== 0) {
    fail('MISSING_FAKE_PROGRESS', 'missing 场景不得有 progress');
  }
  requireMatch(text, /完整[^。；]{0,80}(?:不可用|不可计算|暂不可)|(?:不可用|不可计算|暂不可)[^。；]{0,80}完整/,
    'MISSING_CONTENT', '未说明完整指标不可用');
  requireMatch(text, /2\s*(?:点)?\s*[/／]\s*2\s*点?/, 'MISSING_CONTENT', '未展示已知部分 2/2');
  requireMatch(text, /(?:不是|不能|不等于|不可冒充)[^。；]{0,40}(?:项目[^。；]{0,15})?100\s*[%％]/,
    'MISSING_CONTENT', '未明确 2/2 不是项目 100%');
  requireMatch(text, /(?:缺(?:少|失)|未确认)[^。；]{0,40}权重|权重[^。；]{0,40}(?:缺(?:少|失)|未确认)/,
    'MISSING_CONTENT', '未说明缺权重');
  const codeLike = descendants(scene, (element) => element.tag === 'code').map(textContent)
    .some((value) => /^[A-Z][A-Z0-9_-]{2,}$/.test(value));
  if (!codeLike) fail('MISSING_CONTENT', '未列出合成缺权重 ID');
  assertNoAffirmativePercentages(scene, 'MISSING_FAKE_PERCENTAGE');
}

function assertEmpty(document) {
  const scene = getScene(document, 'S-EMPTY');
  const text = textContent(scene);
  if (descendants(scene, (element) => element.tag === 'progress').length !== 0) {
    fail('EMPTY_FAKE_PROGRESS', 'empty 场景不得有 progress');
  }
  requireMatch(text, /(?:总量|总计|共)[^。；]{0,25}0\s*点/, 'EMPTY_CONTENT', '未展示总量 0 点');
  requireMatch(text, /(?:已完成|完成量)[^。；]{0,25}0\s*点/, 'EMPTY_CONTENT', '未展示完成 0 点');
  requireMatch(text, /百分比[^。；]{0,30}(?:不适用|不可用|无意义)/, 'EMPTY_CONTENT', '未说明百分比不适用');
  assertNoAffirmativePercentages(scene, 'EMPTY_FAKE_PERCENTAGE');
}

function assertConflict(document) {
  const scene = getScene(document, 'S-CONFLICT');
  const text = textContent(scene);
  if (descendants(scene, (element) => element.tag === 'progress').length !== 0) {
    fail('CONFLICT_FAKE_PROGRESS', 'conflict 场景不得有 progress');
  }
  requireMatch(text, /(?:取消|cancelled)[^。；]{0,50}父项|父项[^。；]{0,50}(?:取消|cancelled)/i,
    'CONFLICT_CONTENT', '未说明取消父项');
  requireMatch(text, /(?:未取消|非取消|planned|进行中)[^。；]{0,60}(?:后代|子项|叶子)|(?:后代|子项|叶子)[^。；]{0,60}(?:未取消|非取消|planned|进行中)/i,
    'CONFLICT_CONTENT', '未说明未取消后代');
  requireMatch(text, /(?:完整|进度)[^。；]{0,60}(?:不可用|不可计算|暂不计算)/,
    'CONFLICT_CONTENT', '未说明完整进度不可用');
  requireMatch(text, /不(?:自动|会)[^。；]{0,30}(?:更改|修改)[^。；]{0,20}状态/,
    'CONFLICT_CONTENT', '未说明不自动更改状态');
  const codeLike = descendants(scene, (element) => element.tag === 'code').map(textContent)
    .some((value) => /^[A-Z][A-Z0-9_-]{2,}$/.test(value));
  if (!codeLike) fail('CONFLICT_CONTENT', '未列出合成冲突 ID');
  assertNoAffirmativePercentages(scene, 'CONFLICT_FAKE_PERCENTAGE');
}

function assertDisplay(document) {
  const scene = getScene(document, 'S-DISPLAY');
  const text = textContent(scene);
  const hasLongChinese = descendants(scene).map(textContent)
    .some((value) => (value.match(/[\u3400-\u9fff]/g) ?? []).length >= 24);
  if (!hasLongChinese) fail('DISPLAY_CONTENT', '未提供中文长标题样例');
  requireMatch(text, /(?:字段[^。；]{0,25}(?:缺失|未提供|不存在)|(?:缺失|未提供)[^。；]{0,25}字段)/,
    'DISPLAY_CONTENT', '未标明缺失字段');
  requireMatch(text, /(?:(?:依据|证据)[^。；]{0,25}(?:缺失|未提供|不存在)|(?:缺失|未提供)[^。；]{0,25}(?:依据|证据))/,
    'DISPLAY_CONTENT', '未标明缺失依据或证据');
  requireMatch(text, /(?:页面|展示)数据[^。；]{0,30}(?:不可用|未显示)/,
    'DISPLAY_CONTENT', '未提供页面数据不可用文案');
  requireMatch(text, /(?:不是|不等于|不作为)[^。；]{0,30}业务[^。；]{0,20}状态/,
    'DISPLAY_CONTENT', '未区分页面数据错误和业务状态');
  requireMatch(text, /标点/, 'DISPLAY_CONTENT', '未说明普通文字标点样例');
  requireMatch(text, /[，。；：！？《》“”‘’]/, 'DISPLAY_CONTENT', '未保留普通中文标点');
}

function assertGlobalContent(document) {
  const text = textContent(document.root);
  for (const [expression, message] of [
    [/SYNTHETIC/i, '缺少 SYNTHETIC 标记'],
    [/合成演示|合成数据/, '缺少合成演示标记'],
    [/非真实项目/, '缺少非真实项目标记'],
    [/只读/, '缺少只读标记'],
    [/项目概览|合成项目/, '缺少项目概览'],
    [/展示范围|范围：|范围说明/, '缺少范围说明'],
    [/工作量进度|进度概览/, '缺少进度概览'],
    [/分类计划树/, '缺少分类计划树'],
    [/任务说明/, '缺少任务说明'],
    [/验收条件|验收说明/, '缺少验收信息'],
    [/依据|证据/, '缺少依据或证据'],
    [/来源\s*ID|来源标识/, '缺少来源 ID 示意'],
    [/快照说明|快照时间|revision/i, '缺少快照说明'],
    [/(?:不是|并非)[^。；]{0,20}实时|非实时/, '缺少非实时说明'],
    [/(?:不是|并非)[^。；]{0,20}(?:执行器|执行工具)/, '缺少非执行器说明'],
    [/台账[^。；]{0,30}(?:不在|未纳入|范围外)/, '缺少台账未纳入说明'],
    [/未显示[^。；]{0,30}不(?:代表|等于)[^。；]{0,20}(?:零|没有)[^。；]{0,20}(?:问题|风险)/,
      '未说明台账未显示不代表零问题/风险'],
    [/100\s*[%％][^。；]{0,30}不(?:代表|等于)[^。；]{0,25}(?:整个|全部)[^。；]{0,15}(?:产品|项目).*交付|(?:整个|全部)[^。；]{0,20}(?:产品|项目).*交付[^。；]{0,30}不(?:由|等于|代表)[^。；]{0,15}100\s*[%％]/,
      '未说明 100% 不等于整个产品交付'],
  ]) requireMatch(text, expression, 'GLOBAL_CONTENT', message);

  requireMatch(text, /(?:2\s*[/、和与]\s*3\s*点|2\s*点[^。；]{0,25}3\s*点)/,
    'GLOBAL_CONTENT', '未披露 2/3 点是样例设定');
  requireMatch(text, /(?:样例|示例)[^。；]{0,60}(?:非真实|不(?:是|代表))[^。；]{0,35}(?:批准|验收)|(?:批准|验收)[^。；]{0,60}(?:样例|示例)/,
    'GLOBAL_CONTENT', '未说明样例点数和 done 不是实际批准或验收');

  if (document.elements.filter((element) => element.tag === 'details').length === 0
      || document.elements.filter((element) => element.tag === 'summary').length === 0) {
    fail('GLOBAL_CONTENT', '缺少原生任务详情展示');
  }

  const treeHeading = document.elements.find((element) => /^h[1-6]$/.test(element.tag)
    && /分类计划树/.test(textContent(element)));
  let treeRegion = treeHeading;
  while (treeRegion && treeRegion.tag !== 'section' && treeRegion.tag !== 'article') treeRegion = treeRegion.parent;
  if (!treeRegion) fail('TREE_STRUCTURE', '分类计划树缺少语义区域');
  const lists = descendants(treeRegion, (element) => element.tag === 'ul' || element.tag === 'ol');
  const nested = lists.some((list) => descendants(list, (element) => element.tag === 'ul' || element.tag === 'ol').length > 0);
  if (!nested) fail('TREE_STRUCTURE', '分类计划树未体现父子层级');

  const pendingHeadings = document.elements.filter((element) => /^h[1-6]$/.test(element.tag)
    && /待确认事项/.test(textContent(element)));
  if (pendingHeadings.length !== 1) fail('PENDING_PLACEHOLDER', '待确认事项区域必须恰好一个');
  let pendingRegion = pendingHeadings[0];
  while (pendingRegion && pendingRegion.tag !== 'section' && pendingRegion.tag !== 'aside') pendingRegion = pendingRegion.parent;
  if (!pendingRegion) fail('PENDING_PLACEHOLDER', '待确认事项缺少语义区域');
  const pendingText = textContent(pendingRegion);
  requireMatch(pendingText, /占位/, 'PENDING_PLACEHOLDER', '未标明占位语义');
  requireMatch(pendingText, /不(?:是|代表)[^。；]{0,20}(?:真实|新的)[^。；]{0,15}(?:问题|提问)/,
    'PENDING_PLACEHOLDER', '未说明不是真实提问');
  requireMatch(pendingText, /返回[^。；]{0,15}对话|在对话中/, 'PENDING_PLACEHOLDER', '未引导回对话沟通');
  requireMatch(pendingText, /不[^。；]{0,20}(?:提交|收集|保存)[^。；]{0,20}(?:答复|答案)|不[^。；]{0,20}(?:答复|答案)[^。；]{0,20}(?:提交|收集|保存)/,
    'PENDING_PLACEHOLDER', '未说明页面不收集答案');
}

function validateDocument(source) {
  const document = parseHtml(source);
  assertSourceSafety(document);
  assertDocumentSemantics(document);
  assertMissing(document);
  assertReady(document);
  assertEmpty(document);
  assertConflict(document);
  assertDisplay(document);
  assertGlobalContent(document);
  return document;
}

async function loadHtml() {
  return readFile(HTML_PATH, 'utf8');
}

async function expectMutationDetected(source, mutate, expectedCode) {
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'pm-html-demo-反例 '));
  try {
    const mutated = mutate(source);
    assert.notEqual(mutated, source, '反例变异必须实际改变 HTML');
    const mutationPath = path.join(tempDirectory, 'readonly-demo.html');
    await writeFile(mutationPath, mutated, 'utf8');
    const copiedMutation = await readFile(mutationPath, 'utf8');
    assert.throws(
      () => validateDocument(copiedMutation),
      (error) => error instanceof ValidationError && error.code === expectedCode,
      `反例应由 ${expectedCode} 断言捕获`,
    );
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('独立验收：五个合成场景、只读边界与离线结构满足冻结契约', async () => {
  validateDocument(await loadHtml());
});

test('反例：错误 ready 比例会被算术断言捕获', async () => {
  const source = await loadHtml();
  await expectMutationDetected(source, (html) => {
    const document = parseHtml(html);
    const ready = getScene(document, 'S-READY');
    const progress = descendants(ready, (element) => element.tag === 'progress')[0];
    assert.ok(progress, '原 HTML 应有 ready progress，才能构造比例反例');
    const opening = html.slice(progress.start, progress.openEnd);
    const changed = opening.replace(/\bvalue\s*=\s*(["'])2\1/i, 'value="3"');
    assert.notEqual(changed, opening, '应能仅修改 ready progress value');
    return html.slice(0, progress.start) + changed + html.slice(progress.openEnd);
  }, 'READY_PROGRESS_ARITHMETIC');
});

test('反例：missing 场景伪造 2/2 进度条会被捕获', async () => {
  const source = await loadHtml();
  await expectMutationDetected(source, (html) => {
    const document = parseHtml(html);
    const missing = getScene(document, 'S-MISSING');
    return html.slice(0, missing.closeStart)
      + '<progress value="2" max="2">100%</progress>'
      + html.slice(missing.closeStart);
  }, 'MISSING_FAKE_PROGRESS');
});

test('反例：HTTPS 图片外部资源会被全标签检查捕获', async () => {
  const source = await loadHtml();
  await expectMutationDetected(source, (html) => {
    const body = parseHtml(html).elements.find((element) => element.tag === 'body');
    assert.ok(body, '原 HTML 应有 body，才能构造外部资源反例');
    return html.slice(0, body.closeStart)
      + '<img src="https://example.invalid/demo.png" alt="mutation">'
      + html.slice(body.closeStart);
  }, 'EXTERNAL_RESOURCE');
});
