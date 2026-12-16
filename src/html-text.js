// 四种离线网页共用：修复孤立代理项，替换 C0、DEL 和 C1 控制字符。
export function cleanText(value) {
  return value.toWellFormed().replace(/[\u0000-\u001f\u007f-\u009f]/gu, "\ufffd");
}

export function escapeText(value) {
  return cleanText(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function escapeAttribute(value) {
  return escapeText(value).replaceAll('"', "&quot;");
}

export function bdi(value) {
  return `<bdi>${escapeText(value)}</bdi>`;
}
