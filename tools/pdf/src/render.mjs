// HTML rendering: render chapters in manifest order, build a title page and clickable TOC, and inject the Mermaid runtime.

import MarkdownIt from 'markdown-it';
import { headingSlug, scanHeadings } from './headings.mjs';
import { rewriteLinks } from './links.mjs';
import { MERMAID_RUNTIME } from './mermaid-runtime.mjs';

// Fixed H1 prefix; the manifest title must equal the H1 text with this prefix removed.
// This book uses a colon; the regex also accepts dash variants for tool reuse.
const CHAPTER_PREFIX = /^Chapter\s+\d+\s*(?::|—|–)\s*/;
// Only ## sections enter the TOC; ### and #### still receive anchors.
const TOC_LEVEL = 2;

// Mermaid normalization constants: fix two Mermaid 13 incompatibilities in memory only,
// never rewriting source Markdown. Semicolons in sequence diagram description text are
// treated as statement separators and become commas; arrow/Note prefixes identify message
// lines precisely so semicolons in classDef and similar constructs stay untouched.
const SEQUENCE_START = /^\s*sequenceDiagram\b/;
const NOTE_PREFIX = /^\s*Note\s/;
const SEQUENCE_ARROW = /-{1,2}[>)x]|<{1,2}-{1,2}>|[x)]-{1,2}/;
const DOTS_LABEL = /\|"\."\s+or\s+"\.\."\|/g;

/**
 * Determine whether a line is a sequence diagram message or note (arrow before colon, or Note prefix).
 * @param {string} line single line of text
 * @returns {boolean} true for a message/note line
 */
function isSequenceMessageLine(line) {
  const colon = line.indexOf(':');
  if (colon === -1) return false;
  const prefix = line.slice(0, colon);
  return NOTE_PREFIX.test(prefix) || SEQUENCE_ARROW.test(prefix);
}

/**
 * Normalize Mermaid fence source in memory:
 * 1. On sequenceDiagram message/note lines, replace semicolons after the colon with commas;
 * 2. Replace dotted edge labels `|"." or ".."|` with `|dot or dotdot|`.
 * All other content is preserved, in particular valid semicolons such as flowchart `classDef ...;`.
 * @param {string} content raw fence content
 * @returns {string} normalized content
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
 * Extract unique href="#..." internal link targets from rendered HTML in first-appearance order.
 * @param {string} html rendered HTML
 * @returns {string[]} deduplicated anchor names
 */
export function extractLinkTargets(html) {
  return [...new Set([...String(html).matchAll(/<a href="#([^"]+)"/g)].map(match => match[1]))];
}

/**
 * Escape HTML special characters for text nodes.
 * @param {string} text raw text
 * @returns {string} escaped text
 */
function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Create a markdown-it instance without syntax highlighting that renders mermaid fences as divs.
 * @returns {MarkdownIt} markdown-it instance
 */
function createMarkdown() {
  const md = new MarkdownIt({ html: false, linkify: false, breaks: false, typographer: false });
  const defaultFence = md.renderer.rules.fence;

  md.renderer.rules.fence = (tokens, index, options, env, self) => {
    const token = tokens[index];
    const language = token.info.trim().split(/\s+/)[0];
    if (language === 'mermaid') {
      // mermaid.run() reads innerHTML and decodes entities, so escaped text is restored faithfully.
      // Normalize in memory at render time; source Markdown is never modified.
      return `<div class="mermaid">${escapeHtml(normalizeMermaidSource(token.content))}</div>\n`;
    }
    return defaultFence(tokens, index, options, env, self);
  };

  return md;
}

/**
 * Verify that the manifest title matches the source H1 (without the Chapter N: prefix).
 * @param {import('./config.mjs').Chapter} chapter chapter entry
 * @param {import('./headings.mjs').Heading[]} headings headings for this chapter
 * @returns {void}
 */
function validateTitle(chapter, headings) {
  const h1 = headings.find(heading => heading.level === 1);
  if (h1 === undefined) {
    throw new Error(`Chapter has no H1 heading: ${chapter.file}`);
  }
  const normalized = h1.text.replace(CHAPTER_PREFIX, '').trim();
  if (normalized !== chapter.title.trim()) {
    throw new Error(
      `Manifest title disagrees with source H1: ${chapter.file} (manifest "${chapter.title}", H1 "${normalized}")`,
    );
  }
}

/**
 * Resolve anchors for a chapter's headings by exact lookup in anchorMap; throw on any miss.
 * H1 uses the <file> key (chapter anchor from buildAnchorMap); other headings use <file>#<slug>.
 * No positional fallback or anchor reuse is allowed, preventing silent mis-association.
 * @param {import('./config.mjs').Chapter} chapter chapter entry
 * @param {import('./headings.mjs').Heading[]} headings headings for this chapter
 * @param {Map<string, string>} anchorMap file (with optional fragment) to anchor map
 * @returns {string[]} anchors aligned one-to-one with headings
 */
function resolveAnchors(chapter, headings, anchorMap) {
  return headings.map(heading => {
    const key = heading.level === 1 ? chapter.file : `${chapter.file}#${heading.slug}`;
    if (!anchorMap.has(key)) {
      throw new Error(`Missing heading anchor: ${chapter.file} (heading "${heading.text}", key "${key}")`);
    }
    return anchorMap.get(key);
  });
}

/**
 * Derive slugs from token inline.content and match anchors to scanned headings by exact slug.
 * Position-based pairing is avoided because hash lines in fences or setext headings could
 * shift positions. Assert equal counts, then consume each slug from a remaining set, throwing
 * on any mismatch rather than silently reusing another anchor.
 * @param {object[]} tokens markdown-it token list
 * @param {import('./headings.mjs').Heading[]} headings scanned headings for this chapter
 * @param {Map<string, string>} anchorMap file (with optional fragment) to anchor map
 * @param {import('./config.mjs').Chapter} chapter chapter entry (for error reporting)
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
      `Heading count mismatch: ${file} (scanned ${headings.length}, rendered ${headingTokens.length})`,
    );
  }

  // The remaining set enforces one-to-one matching even when two tokens share a slug.
  const remaining = new Set(headings.map(heading => heading.slug));
  for (const { token, index } of headingTokens) {
    const level = Number(token.tag.slice(1));
    const inline = tokens[index + 1];
    const content = inline !== undefined && inline.type === 'inline' ? inline.content : '';
    const slug = headingSlug(content);
    if (!remaining.has(slug)) {
      throw new Error(`Heading anchor match failed: ${file} (slug "${slug}" missing from scan or matched twice)`);
    }
    remaining.delete(slug);
    // H1 uses the chapter anchor (<file> key), others use <file>#<slug>, as in resolveAnchors.
    const key = level === 1 ? file : `${file}#${slug}`;
    if (!anchorMap.has(key)) {
      throw new Error(`Missing heading anchor: ${file} (key "${key}")`);
    }
    token.attrSet('id', anchorMap.get(key));
  }
}

/**
 * Render one chapter: rewrite links, inject heading ids by slug, convert mermaid fences.
 * @param {string} markdown raw Markdown
 * @param {import('./config.mjs').Chapter} chapter chapter entry
 * @param {import('./headings.mjs').Heading[]} headings scanned headings for this chapter
 * @param {Map<string, string>} anchorMap file (with optional fragment) to anchor map
 * @param {MarkdownIt} md markdown-it instance
 * @returns {string} chapter HTML
 */
function renderChapter(markdown, chapter, headings, anchorMap, md) {
  const rewritten = rewriteLinks(markdown, chapter.file, anchorMap);
  const tokens = md.parse(rewritten, {});
  matchHeadingAnchors(tokens, headings, anchorMap, chapter);
  return md.renderer.render(tokens, md.options, {});
}

/**
 * Build TOC HTML grouped by part, with chapter titles and ## section headings.
 * @param {import('./config.mjs').Chapter[]} chapters chapter list
 * @param {Map<string, {text: string, anchor: string}[]>} sections ## sections per chapter
 * @param {Map<string, string>} chapterAnchors H1 anchors per chapter
 * @returns {string} TOC HTML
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
 * Render the whole book: title page + TOC + body, with Mermaid runtime and pagination CSS.
 * @param {import('./config.mjs').Chapter[]} chapters chapters in manifest order
 * @param {import('./config.mjs').BuildConfig} config build configuration
 * @param {Map<string, string>} anchorMap file (with optional fragment) to anchor map
 * @param {(path: string) => string} read reads Markdown text by chapter filename
 * @returns {{html: string, headingCount: number, internalLinkCount: number}} render result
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
