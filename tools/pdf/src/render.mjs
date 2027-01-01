// HTML 渲染：按清单顺序渲染章节，生成标题页、可点击目录并注入 Mermaid 运行时。

import MarkdownIt from 'markdown-it';
import { headingSlug, scanHeadings } from './headings.mjs';
import { rewriteLinks } from './links.mjs';
import { MERMAID_RUNTIME } from './mermaid-runtime.mjs';

// H1 的固定前缀；清单 title 必须等于去掉该前缀后的 H1 文本。
// 本章书稿使用冒号写法；正则同时兼容破折号/短横线变体，便于工具复用。
const CHAPTER_PREFIX = /^Chapter\s+\d+\s*(?::|—|–)\s*/;
// 目录只纳入 ## 小节；### 与 #### 仍获得锚点但不进入目录。
const TOC_LEVEL = 2;

// Mermaid 源码规范化常量：只修正两类与 Mermaid 13 不兼容的写法，全部在内存中完成，
// 绝不回写源 Markdown。序列图的说明文本里分号会被当作语句分隔符，需换成逗号；
// 箭头/Note 前缀用于精确识别「消息行」，避免误伤 classDef 等其他写法中的分号。
const SEQUENCE_START = /^\s*sequenceDiagram\b/;
const NOTE_PREFIX = /^\s*Note\s/;
const SEQUENCE_ARROW = /-{1,2}[>)x]|<{1,2}-{1,2}>|[x)]-{1,2}/;
const DOTS_LABEL = /\|"\."\s+or\s+"\.\."\|/g;

/**
 * 判断一行是否为序列图的消息或注释行（冒号前含箭头或以 Note 开头）。
 * @param {string} line 单行文本
 * @returns {boolean} 是否为消息/注释行
 */
function isSequenceMessageLine(line) {
  const colon = line.indexOf(':');
  if (colon === -1) return false;
  const prefix = line.slice(0, colon);
  return NOTE_PREFIX.test(prefix) || SEQUENCE_ARROW.test(prefix);
}

/**
 * 在内存中规范化 Mermaid 围栏源码：
 * 1. sequenceDiagram 的消息/注释行，仅把冒号之后的分号换成逗号；
 * 2. 点号边标签 `|"." or ".."|` 换成文字标签 `|dot or dotdot|`。
 * 其余内容原样保留，尤其不触碰 flowchart 的 `classDef ...;` 等合法分号。
 * @param {string} content 原始围栏内容
 * @returns {string} 规范化后的内容
 */
export function normalizeMermaidSource(content) {
  const lines = String(content).split(/\r?\n/);
  const first = lines.find(line => line.trim() !== '' && !line.trim().startsWith('%%'));
  const isSequence = first !== undefined && SEQUENCE_START.test(first);

  const normalized = lines.map(line => {
    if (isSequence && isSequenceMessageLine(line)) {
      const colon = line.indexOf(':');
      return line.slice(0, colon + 1) + line.slice(colon + 1).replace(/;/g, ',');
    }
    return line;
  });

  return normalized.join('\n').replace(DOTS_LABEL, '|dot or dotdot|');
}

/**
 * 从渲染后的 HTML 提取内部链接 href="#..." 的唯一目标名，保持首次出现顺序。
 * @param {string} html 渲染后的 HTML
 * @returns {string[]} 去重后的锚点名列表
 */
export function extractLinkTargets(html) {
  return [...new Set([...String(html).matchAll(/<a href="#([^"]+)"/g)].map(match => match[1]))];
}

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
      // 先做内存规范化：源书稿中两类 Mermaid 13 不兼容写法在渲染时修正，不改源文件。
      return `<div class="mermaid">${escapeHtml(normalizeMermaidSource(token.content))}</div>\n`;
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
 * 为本章标题解析锚点，一律按 anchorMap 精确查找，缺项即抛错。
 * H1 用 <文件名> 键（buildAnchorMap 写入的章锚点），其余标题用 <文件名>#<slug> 键。
 * 不做任何按序回退或复用，避免锚点映射不完整时静默串到别的书签。
 * @param {import('./config.mjs').Chapter} chapter 章节条目
 * @param {import('./headings.mjs').Heading[]} headings 该章标题列表
 * @param {Map<string, string>} anchorMap 文件（含片段）到锚点的映射
 * @returns {string[]} 与 headings 一一对应的锚点
 */
function resolveAnchors(chapter, headings, anchorMap) {
  return headings.map(heading => {
    const key = heading.level === 1 ? chapter.file : `${chapter.file}#${heading.slug}`;
    if (!anchorMap.has(key)) {
      throw new Error(`缺少标题锚点: ${chapter.file}（标题「${heading.text}」，键「${key}」）`);
    }
    return anchorMap.get(key);
  });
}

/**
 * 按 token 的 inline.content 推导 slug，与扫描结果按 slug 精确匹配锚点。
 * 不再按出现顺序配对：围栏内井号行、setext 标题等此前会造成位置偏移、静默错配。
 * 先断言数量一致，再逐个按 slug 取 anchorMap 中的锚点，任何不一致都抛错而非静默串位。
 * @param {object[]} tokens markdown-it 解析后的 token 列表
 * @param {import('./headings.mjs').Heading[]} headings 本章扫描到的标题
 * @param {Map<string, string>} anchorMap 文件（含片段）到锚点的映射
 * @param {import('./config.mjs').Chapter} chapter 章节条目（错误信息定位）
 * @returns {void}
 */
export function matchHeadingAnchors(tokens, headings, anchorMap, chapter) {
  const file = chapter.file;
  const headingTokens = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== 'heading_open') continue;
    const level = Number(token.tag.slice(1));
    if (level < 1 || level > 4) continue;
    headingTokens.push({ token, index });
  }

  if (headingTokens.length !== headings.length) {
    throw new Error(
      `标题数量不一致: ${file}（扫描 ${headings.length}，渲染 ${headingTokens.length}）`,
    );
  }

  // 用剩余集合保证一一对应：数量相等但两个 token 命中同一 slug 也不允许静默串位。
  const remaining = new Set(headings.map(heading => heading.slug));
  for (const { token, index } of headingTokens) {
    const level = Number(token.tag.slice(1));
    const inline = tokens[index + 1];
    const content = inline !== undefined && inline.type === 'inline' ? inline.content : '';
    const slug = headingSlug(content);
    if (!remaining.has(slug)) {
      throw new Error(`标题锚点匹配失败: ${file}（slug「${slug}」未在扫描结果中或重复命中）`);
    }
    remaining.delete(slug);
    // H1 用章锚点（<file> 键），其余用 <file>#<slug> 键；与 resolveAnchors 保持一致。
    const key = level === 1 ? file : `${file}#${slug}`;
    if (!anchorMap.has(key)) {
      throw new Error(`缺少标题锚点: ${file}（键「${key}」）`);
    }
    token.attrSet('id', anchorMap.get(key));
  }
}

/**
 * 渲染单章正文：改写链接、按 slug 注入标题 id、转换 mermaid 围栏。
 * @param {string} markdown 原始 Markdown
 * @param {import('./config.mjs').Chapter} chapter 章节条目
 * @param {import('./headings.mjs').Heading[]} headings 本章扫描到的标题
 * @param {Map<string, string>} anchorMap 文件（含片段）到锚点的映射
 * @param {MarkdownIt} md markdown-it 实例
 * @returns {string} 章节 HTML
 */
function renderChapter(markdown, chapter, headings, anchorMap, md) {
  const rewritten = rewriteLinks(markdown, chapter.file, anchorMap);
  const tokens = md.parse(rewritten, {});
  matchHeadingAnchors(tokens, headings, anchorMap, chapter);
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

    body.push(`<section class="chapter">\n${renderChapter(markdown, chapter, headings, anchorMap, md)}</section>`);
  }

  const subtitle = config.subtitle === null || config.subtitle === undefined
    ? ''
    : `<p class="book-subtitle">${escapeHtml(config.subtitle)}</p>\n`;
  const covers = config.covers === null || config.covers === undefined
    ? ''
    : `<p class="book-covers">Covers ${escapeHtml(config.covers)}</p>\n`;
  const titlePage = [
    '<div class="title-page">',
    `<h1 class="book-title">${escapeHtml(config.title)}</h1>`,
    subtitle.trimEnd(),
    covers.trimEnd(),
    '</div>',
  ].filter(line => line !== '').join('\n');

  const toc = renderToc(chapters, sections, chapterAnchors);
  const html = `<!DOCTYPE html>
<html lang="en">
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
