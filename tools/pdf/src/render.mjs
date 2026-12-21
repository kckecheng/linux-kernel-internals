// HTML 渲染：按清单顺序渲染章节，生成标题页、可点击目录并注入 Mermaid 运行时。

import MarkdownIt from 'markdown-it';
import { scanHeadings } from './headings.mjs';
import { rewriteLinks } from './links.mjs';
import { MERMAID_RUNTIME } from './mermaid-runtime.mjs';

// H1 的固定前缀；清单 title 必须等于去掉该前缀后的 H1 文本。
// 冒号为标准写法，同时兼容书中第 31 章使用的破折号排版变体。
const CHAPTER_PREFIX = /^Chapter\s+\d+\s*(?::|—|–)\s*/;
// 目录只纳入 ## 小节；### 与 #### 仍获得锚点但不进入目录。
const TOC_LEVEL = 2;

/**
 * 转义 HTML 特殊字符，供文本节点使用。
 * @param {string} text 原始文本
 * @returns {string} 转义后的文本
 */
function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 创建不带语法高亮的 markdown-it 实例，并把 mermaid 围栏渲染为 div。
 * @returns {MarkdownIt} markdown-it 实例
 */
function createMarkdown() {
  const md = new MarkdownIt({ html: false, linkify: false, breaks: false, typographer: false });
  const defaultFence = md.renderer.rules.fence;

  md.renderer.rules.fence = (tokens, index, options, env, self) => {
    const token = tokens[index];
    const language = token.info.trim().split(/\s+/)[0];
    if (language === 'mermaid') {
      // mermaid.run() 读取 innerHTML 并解码实体，因此转义后的文本可被正确还原。
      return `<div class="mermaid">${escapeHtml(token.content)}</div>\n`;
    }
    return defaultFence(tokens, index, options, env, self);
  };

  return md;
}

/**
 * 校验清单 title 与源 H1（去掉 Chapter N: 前缀）一致。
 * @param {import('./config.mjs').Chapter} chapter 章节条目
 * @param {import('./headings.mjs').Heading[]} headings 该章标题列表
 * @returns {void}
 */
function validateTitle(chapter, headings) {
  const h1 = headings.find(heading => heading.level === 1);
  if (h1 === undefined) {
    throw new Error(`章节缺少 H1 标题: ${chapter.file}`);
  }
  const normalized = h1.text.replace(CHAPTER_PREFIX, '').trim();
  if (normalized !== chapter.title.trim()) {
    throw new Error(
      `清单标题与源 H1 不一致: ${chapter.file}（清单「${chapter.title}」，H1「${normalized}」）`,
    );
  }
}

/**
 * 为本章标题解析最终锚点。
 * 优先按 <文件>#<slug> 查 anchorMap（与 buildAnchorMap 使用同一 slug 规则）；
 * 兼容仅提供占位映射的场景，再退化为按出现顺序取本章的锚点值，最后回退到扫描得到的锚点。
 * @param {import('./config.mjs').Chapter} chapter 章节条目
 * @param {import('./headings.mjs').Heading[]} headings 该章标题列表
 * @param {Map<string, string>} anchorMap 文件（含片段）到锚点的映射
 * @returns {string[]} 与 headings 一一对应的锚点
 */
function resolveAnchors(chapter, headings, anchorMap) {
  const chapterAnchor = anchorMap.get(chapter.file);
  const prefix = `${chapter.file}#`;
  const fallback = [];
  for (const [key, value] of anchorMap) {
    if (key.startsWith(prefix) && value !== chapterAnchor && !fallback.includes(value)) {
      fallback.push(value);
    }
  }

  const used = new Set();
  let cursor = 0;

  return headings.map(heading => {
    let anchor;
    if (heading.level === 1) {
      anchor = chapterAnchor ?? heading.anchor;
    } else {
      const key = `${prefix}${heading.slug}`;
      if (anchorMap.has(key)) {
        anchor = anchorMap.get(key);
      } else {
        while (cursor < fallback.length && used.has(fallback[cursor])) cursor += 1;
        anchor = cursor < fallback.length ? fallback[cursor] : heading.anchor;
        cursor += 1;
      }
    }
    used.add(anchor);
    return anchor;
  });
}

/**
 * 渲染单章正文：改写链接、注入标题 id、转换 mermaid 围栏。
 * @param {string} markdown 原始 Markdown
 * @param {import('./config.mjs').Chapter} chapter 章节条目
 * @param {string[]} anchors 与标题一一对应的锚点
 * @param {Map<string, string>} anchorMap 文件（含片段）到锚点的映射
 * @param {MarkdownIt} md markdown-it 实例
 * @returns {string} 章节 HTML
 */
function renderChapter(markdown, chapter, anchors, anchorMap, md) {
  const rewritten = rewriteLinks(markdown, chapter.file, anchorMap);
  const tokens = md.parse(rewritten, {});
  let index = 0;

  for (const token of tokens) {
    if (token.type !== 'heading_open') continue;
    const level = Number(token.tag.slice(1));
    if (level < 1 || level > 4) continue;
    const anchor = anchors[index];
    index += 1;
    if (anchor !== undefined) token.attrSet('id', anchor);
  }

  return md.renderer.render(tokens, md.options, {});
}

/**
 * 构建目录 HTML：按 part 分组，章条目来自 title，节条目来自 ## 标题。
 * @param {import('./config.mjs').Chapter[]} chapters 章节列表
 * @param {Map<string, {text: string, anchor: string}[]>} sections 每章的 ## 小节
 * @param {Map<string, string>} chapterAnchors 每章 H1 锚点
 * @returns {string} 目录 HTML
 */
function renderToc(chapters, sections, chapterAnchors) {
  const parts = new Map();
  for (const chapter of chapters) {
    if (!parts.has(chapter.part)) parts.set(chapter.part, []);
    parts.get(chapter.part).push(chapter);
  }

  const lines = [];
  for (const [part, group] of parts) {
    lines.push(`<p class="toc-part">${escapeHtml(part)}</p>`);
    for (const chapter of group) {
      const chapterAnchor = chapterAnchors.get(chapter.file);
      lines.push(
        `<p class="toc-chapter"><a href="#${escapeHtml(chapterAnchor)}">${escapeHtml(`${chapter.number}. ${chapter.title}`)}</a></p>`,
      );
      for (const section of sections.get(chapter.file) ?? []) {
        lines.push(
          `<p class="toc-section"><a href="#${escapeHtml(section.anchor)}">${escapeHtml(section.text)}</a></p>`,
        );
      }
    }
  }
  return lines.join('\n');
}

/**
 * 渲染整本书：标题页 + 目录 + 正文，并注入 Mermaid 运行时与分页 CSS。
 * @param {import('./config.mjs').Chapter[]} chapters 清单顺序的章节列表
 * @param {import('./config.mjs').BuildConfig} config 构建配置
 * @param {Map<string, string>} anchorMap 文件（含片段）到锚点的映射
 * @param {(path: string) => string} read 按章节文件名读取 Markdown 文本
 * @returns {{html: string, headingCount: number, internalLinkCount: number}} 渲染结果
 */
export function renderBook(chapters, config, anchorMap, read) {
  const md = createMarkdown();
  const sections = new Map();
  const chapterAnchors = new Map();
  const body = [];
  let headingCount = 0;

  for (const chapter of chapters) {
    const markdown = read(chapter.file);
    const headings = scanHeadings(markdown, chapter.number);
    validateTitle(chapter, headings);

    const anchors = resolveAnchors(chapter, headings, anchorMap);
    headingCount += headings.length;
    chapterAnchors.set(chapter.file, anchors[0]);

    sections.set(
      chapter.file,
      headings
        .map((heading, index) => ({ heading, anchor: anchors[index] }))
        .filter(({ heading }) => heading.level === TOC_LEVEL)
        .map(({ heading, anchor }) => ({ text: heading.text, anchor })),
    );

    body.push(`<section class="chapter">\n${renderChapter(markdown, chapter, anchors, anchorMap, md)}</section>`);
  }

  const subtitle = config.subtitle === null || config.subtitle === undefined
    ? ''
    : `<p class="book-subtitle">${escapeHtml(config.subtitle)}</p>\n`;
  const titlePage = [
    '<div class="title-page">',
    `<h1 class="book-title">${escapeHtml(config.title)}</h1>`,
    subtitle.trimEnd(),
    '<p class="book-date">日期：____________</p>',
    '</div>',
  ].filter(line => line !== '').join('\n');

  const toc = renderToc(chapters, sections, chapterAnchors);
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${escapeHtml(config.title)}</title>
<style>
@page { size: A4; margin: 20mm 18mm; @bottom-center { content: counter(page); } }
html { font-size: 11pt; }
body { font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; line-height: 1.55; color: #1a1a1a; }
.title-page { page-break-after: always; break-after: page; }
#book-toc { page-break-after: always; break-after: page; }
h1 { page-break-before: always; break-before: page; }
#book-body section.chapter:first-of-type h1 { page-break-before: auto; break-before: auto; }
.title-page h1 { page-break-before: auto; break-before: auto; }
.mermaid svg { max-width: 100%; height: auto; }
pre, code { font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; }
</style>
${MERMAID_RUNTIME}
</head>
<body>
${titlePage}
<nav id="book-toc">
${toc}
</nav>
<main id="book-body">
${body.join('\n')}
</main>
</body>
</html>
`;

  const internalLinkCount = (html.match(/<a href="#/g) ?? []).length;
  return { html, headingCount, internalLinkCount };
}
