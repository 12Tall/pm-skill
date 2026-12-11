import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRECTORIES = new Set([".git", ".pm", ".pi", "node_modules"]);

function markdownFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRECTORIES.has(entry.name)) files.push(...markdownFiles(join(directory, entry.name)));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(join(directory, entry.name));
    }
  }
  return files;
}

// GitHub heading anchor: lower case, drop punctuation except "-" and "_", spaces to "-".
function headingSlug(heading) {
  return heading
    .replace(/`/g, "")
    .replace(/<[^>]+>/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

function anchorsFromText(text) {
  const anchors = new Set();
  const seen = new Map();
  const add = (heading) => {
    const slug = headingSlug(heading);
    let count = seen.get(slug) ?? 0;
    let anchor = count === 0 ? slug : `${slug}-${count}`;
    while (anchors.has(anchor)) {
      count += 1;
      anchor = `${slug}-${count}`;
    }
    seen.set(slug, count + 1);
    anchors.add(anchor);
  };
  // Lines that cannot be (part of) a plain paragraph: tables, quotes, list items.
  const notParagraph = (line) => /^\s*(\||>|[*+-]\s|\d+[.)]\s)/u.test(line);
  let fenced = false;
  let paragraph = [];
  for (const line of text.split(/\r?\n/u)) {
    if (/^```/u.test(line)) {
      fenced = !fenced;
      paragraph = [];
      continue;
    }
    if (fenced) continue;
    const atx = /^#{1,6}\s+(.*)$/u.exec(line);
    if (atx) {
      add(atx[1]);
      paragraph = [];
      continue;
    }
    // Setext: "===" or "---" directly under a plain paragraph; the heading is the whole paragraph.
    if (/^ {0,3}(=+|-+)\s*$/u.test(line) && paragraph.length > 0) {
      add(paragraph.map((part) => part.trim()).join(" "));
      paragraph = [];
      continue;
    }
    // Blank lines, thematic breaks (---, ***, ___) and non-paragraph blocks end a paragraph.
    const thematicBreak = /^ {0,3}([-*_])([ \t]*\1){2,}[ \t]*$/u.test(line);
    if (line.trim() === "" || thematicBreak || notParagraph(line)) {
      paragraph = [];
    } else {
      paragraph.push(line);
    }
  }
  return anchors;
}

function linkTargets(text) {
  const withoutFences = text.replace(/```[\s\S]*?```/gu, "");
  return [...withoutFences.matchAll(/\]\(([^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/gu)].map((match) => match[1]);
}

const anchorCache = new Map();
function anchorsOf(file) {
  if (!anchorCache.has(file)) anchorCache.set(file, anchorsFromText(readFileSync(file, "utf8")));
  return anchorCache.get(file);
}

test("link targets include links that carry a title", () => {
  assert.deepEqual(linkTargets('[x](missing-file.md "title") [y](b.md)'), ["missing-file.md", "b.md"]);
});

test("setext headings produce anchors", () => {
  const anchors = anchorsFromText("Title\n=====\n\nSub Part\n--------\n");
  assert.equal(anchors.has("title"), true);
  assert.equal(anchors.has("sub-part"), true);
});

test("setext headings may start with emphasis and span several lines", () => {
  assert.equal(anchorsFromText("*Title*\n---\n").has("title"), true);
  const multi = anchorsFromText("First\nSecond\n---\n");
  assert.equal(multi.has("first-second"), true);
  assert.equal(multi.has("second"), false);
});

test("list items and quotes are not setext heading text", () => {
  assert.deepEqual([...anchorsFromText("- item\n---\n\n> quote\n===\n\n1. one\n---\n")], []);
});

test("a thematic break before a paragraph is not part of the next setext heading", () => {
  assert.deepEqual([...anchorsFromText("---\nTitle\n---\n")], ["title"]);
  assert.deepEqual([...anchorsFromText("***\nTitle\n===\n")], ["title"]);
  // Only spaces and tabs may separate thematic-break markers; a no-break space makes it text.
  assert.deepEqual([...anchorsFromText("___\u00a0\nTitle\n===\n")], ["___-title"]);
});

test("thematic breaks and table separators are not setext headings", () => {
  const anchors = anchorsFromText("Text\n\n---\n\n| a |\n| --- |\n");
  assert.deepEqual([...anchors], []);
});

test("duplicate headings skip anchors that already exist, as GitHub does", () => {
  const anchors = anchorsFromText("# a\n# a\n# a-1\n");
  assert.deepEqual([...anchors].sort(), ["a", "a-1", "a-1-1"]);
});

test("every relative Markdown link and #anchor in the repository resolves", () => {
  const broken = [];
  for (const file of markdownFiles(repositoryRoot)) {
    for (const target of linkTargets(readFileSync(file, "utf8"))) {
      if (/^[a-z][a-z0-9+.-]*:/iu.test(target)) continue;
      const [pathPart, anchor] = target.split("#");
      const resolved = pathPart ? resolve(dirname(file), decodeURI(pathPart)) : file;
      const where = `${relative(repositoryRoot, file)} -> ${target}`;
      if (!existsSync(resolved)) {
        broken.push(`missing ${where}`);
      } else if (anchor && resolved.endsWith(".md")
        && !anchorsOf(resolved).has(decodeURIComponent(anchor).toLowerCase())) {
        broken.push(`anchor ${where}`);
      }
    }
  }
  assert.deepEqual(broken, []);
});
