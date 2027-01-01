import { test, expect } from 'bun:test';
import MarkdownIt from 'markdown-it';
import { renderBook, matchHeadingAnchors } from '../src/render.mjs';
import { scanHeadings } from '../src/headings.mjs';

const chapters = [{ number: 1, file: '01-first-chapter.md', title: 'First chapter', part: 'I — Fixture' }];
const config = { root: '', manifestPath: '', outPath: '', title: 'Mini Book', subtitle: null, tocDepth: 2, headed: false };
const anchorMap = new Map([
  ['01-first-chapter.md', 'ch01'],
  ['01-first-chapter.md#11-a-section-with-colon', 'h-1-11-a-section'],
]);

test('renderBook generates the title page and TOC and writes ids on headings', () => {
  const read = () => '# Chapter 1: First chapter\n## 1.1 A `section`: with colon\nText [link](01-first-chapter.md).\n';
  const { html } = renderBook(chapters, config, anchorMap, read);
  expect(html).toContain('<h1 id="ch01">Chapter 1: First chapter</h1>');
  expect(html).toContain('id="h-1-11-a-section"');
  expect(html).toContain('href="#ch01"');
  expect(html).toContain('href="#h-1-11-a-section"');
});

test('renderBook declares the English book language on the root element', () => {
  const read = () => '# Chapter 1: First chapter\n## 1.1 Section\n';
  const localMap = new Map([
    ['01-first-chapter.md', 'ch01'],
    ['01-first-chapter.md#11-section', 'h-1-11-section'],
  ]);
  const { html } = renderBook(chapters, config, localMap, read);
  expect(html).toContain('<html lang="en">');
  expect(html).not.toContain('lang="zh-CN"');
});

test('renderBook injects the mermaid runtime and omits raw mermaid fences', () => {
  const read = () => '# Chapter 1: First chapter\n```mermaid\ngraph TD\n  A[Colon: `code`] --> B\n```\n';
  const { html } = renderBook(chapters, config, anchorMap, read);
  expect(html).toContain('class="mermaid"');
  expect(html).not.toContain('```mermaid');
  expect(html).toContain('mermaid.initialize');
});

test('renderBook creates TOC entries only for ## headings', () => {
  const localMap = new Map([
    ['01-first-chapter.md', 'ch01'],
    ['01-first-chapter.md#11-section', 'h-1-11-section'],
    ['01-first-chapter.md#111-subsection', 'h-1-111-subsection'],
    ['01-first-chapter.md#1111-deep', 'h-1-1111-deep'],
  ]);
  const read = () => '# Chapter 1: First chapter\n## 1.1 Section\n### 1.1.1 Subsection\n#### 1.1.1.1 Deep\n';
  const { html } = renderBook(chapters, config, localMap, read);
  const toc = html.slice(html.indexOf('id="book-toc"'), html.indexOf('id="book-body"'));
  expect(toc).toContain('1.1 Section');
  expect(toc).not.toContain('1.1.1 Subsection');
});

test('renderBook throws on a missing heading anchor instead of reusing another anchor', () => {
  const incomplete = new Map([
    ['01-first-chapter.md', 'ch01'],
    ['01-first-chapter.md#11-a-section-with-colon', 'h-1-11-a-section'],
  ]);
  const read = () => '# Chapter 1: First chapter\n## 1.1 A `section`: with colon\n## 1.2 Other section\n';
  expect(() => renderBook(chapters, config, incomplete, read))
    .toThrow(/Missing heading anchor: 01-first-chapter\.md/);
});

test('renderBook throws when the manifest title differs from the source H1', () => {
  const mismatched = [{ ...chapters[0], title: 'Wrong title' }];
  const read = () => '# Chapter 1: First chapter\n';
  expect(() => renderBook(mismatched, config, anchorMap, read))
    .toThrow(/Manifest title disagrees with source H1: 01-first-chapter\.md/);
});

test('renderBook headingCount and internalLinkCount match the HTML', () => {
  const localMap = new Map([
    ['01-first-chapter.md', 'ch01'],
    ['01-first-chapter.md#11-a-section', 'h-1-11-a-section'],
    ['01-first-chapter.md#111-subsection', 'h-1-111-subsection'],
    ['01-first-chapter.md#1111-deep', 'h-1-1111-deep'],
  ]);
  const read = () => [
    '# Chapter 1: First chapter',
    '## 1.1 A section',
    '### 1.1.1 Subsection',
    '#### 1.1.1.1 Deep',
    'See [chapter](01-first-chapter.md) and [section](01-first-chapter.md#11-a-section).',
    '',
  ].join('\n');
  const result = renderBook(chapters, config, localMap, read);
  const body = result.html.slice(result.html.indexOf('id="book-body"'));

  // The title page h1 is excluded from headingCount, so count H1-H4 in the body only.
  expect(result.headingCount).toBe((body.match(/<h[1-4][ >]/g) ?? []).length);
  // Body links and TOC links are both emitted as <a href="#..."> and counted together.
  expect(result.internalLinkCount).toBe((result.html.match(/<a href="#/g) ?? []).length);
  expect(result.headingCount).toBe(4);
  expect(result.internalLinkCount).toBe(4);
});

test('renderBook does not generate heading ids for hash lines inside fences', () => {
  const localMap = new Map([
    ['01-first-chapter.md', 'ch01'],
    ['01-first-chapter.md#11-real', 'h-1-11-real'],
  ]);
  const read = () => [
    '# Chapter 1: First chapter',
    '```',
    '# Fake heading',
    '```',
    '## 1.1 Real',
    '',
  ].join('\n');
  const { html } = renderBook(chapters, config, localMap, read);
  expect(html).not.toContain('Fake heading</h');
  expect(html).toContain('<h2 id="h-1-11-real">1.1 Real</h2>');
});

test('renderBook injects anchors for setext headings', () => {
  const localMap = new Map([
    ['01-first-chapter.md', 'ch01'],
    ['01-first-chapter.md#a-section', 'h-1-a-section'],
  ]);
  const read = () => '# Chapter 1: First chapter\n\nA section\n---------\n';
  const { html, headingCount } = renderBook(chapters, config, localMap, read);
  expect(headingCount).toBe(2);
  expect(html).toContain('<h2 id="h-1-a-section">A section</h2>');
});

test('matchHeadingAnchors throws on a heading count mismatch', () => {
  const md = new MarkdownIt();
  const tokens = md.parse('# Chapter 1: First chapter\n## 1.1 One\n', {});
  const headings = scanHeadings('# Chapter 1: First chapter\n', 1);
  const anchorMap = new Map([['01-first-chapter.md', 'ch01']]);
  expect(() => matchHeadingAnchors(tokens, headings, anchorMap, chapters[0]))
    .toThrow(/Heading count mismatch/);
});

test('matchHeadingAnchors matches by exact slug rather than position', () => {
  const md = new MarkdownIt();
  const source = '# Chapter 1: First chapter\n## 1.1 Real section\n';
  const tokens = md.parse(source, {});
  const headings = scanHeadings(source, 1);
  const anchorMap = new Map([
    ['01-first-chapter.md', 'ch01'],
    ['01-first-chapter.md#11-real-section', 'h-1-11-real-section'],
  ]);
  expect(() => matchHeadingAnchors(tokens, headings, anchorMap, chapters[0])).not.toThrow();
  const h2Open = tokens.find((t, i) => t.type === 'heading_open' && tokens[i + 1]?.content === '1.1 Real section');
  expect(h2Open.attrGet('id')).toBe('h-1-11-real-section');
});

test('renderBook emits the Covers baseline line on the cover and no date placeholder', () => {
  const withCovers = { ...config, covers: 'Linux 7.4 (x86_64)' };
  const read = () => '# Chapter 1: First chapter\n';
  const { html } = renderBook(chapters, withCovers, anchorMap, read);
  expect(html).toContain('<p class="book-covers">Covers Linux 7.4 (x86_64)</p>');
  expect(html).not.toContain('Date:');
});

test('renderBook omits the baseline line when covers is absent', () => {
  const read = () => '# Chapter 1: First chapter\n';
  const { html } = renderBook(chapters, config, anchorMap, read);
  expect(html).not.toContain('book-covers');
  expect(html).not.toContain('Date:');
});
