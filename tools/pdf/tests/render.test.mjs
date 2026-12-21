import { test, expect } from 'bun:test';
import { renderBook } from '../src/render.mjs';

const chapters = [{ number: 1, file: '01-first-chapter.md', title: 'First chapter', part: 'I — Fixture' }];
const config = { root: '', manifestPath: '', outPath: '', title: 'Mini Book', subtitle: null, tocDepth: 2, headed: false };
const anchorMap = new Map([
  ['01-first-chapter.md', 'ch01'],
  ['01-first-chapter.md#11-a-section-with-colon', 'h-1-11-a-section'],
]);

test('renderBook 生成标题页与 TOC，并为标题写入 id', () => {
  const read = () => '# Chapter 1: First chapter\n## 1.1 A `section`: with colon\nText [link](01-first-chapter.md).\n';
  const { html } = renderBook(chapters, config, anchorMap, read);
  expect(html).toContain('<h1 id="ch01">Chapter 1: First chapter</h1>');
  expect(html).toContain('id="h-1-11-a-section"');
  expect(html).toContain('href="#ch01"');
  expect(html).toContain('href="#h-1-11-a-section"');
});

test('renderBook 注入 mermaid 运行时且不输出原始 mermaid 围栏', () => {
  const read = () => '# Chapter 1: First chapter\n```mermaid\ngraph TD\n  A[Colon: `code`] --> B\n```\n';
  const { html } = renderBook(chapters, config, anchorMap, read);
  expect(html).toContain('class="mermaid"');
  expect(html).not.toContain('```mermaid');
  expect(html).toContain('mermaid.initialize');
});

test('renderBook 只对 ## 生成 TOC 条目', () => {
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

test('renderBook 对缺失的标题锚点抛错而不复用其他锚点', () => {
  const incomplete = new Map([
    ['01-first-chapter.md', 'ch01'],
    ['01-first-chapter.md#11-a-section-with-colon', 'h-1-11-a-section'],
  ]);
  const read = () => '# Chapter 1: First chapter\n## 1.1 A `section`: with colon\n## 1.2 Other section\n';
  expect(() => renderBook(chapters, config, incomplete, read))
    .toThrow(/缺少标题锚点: 01-first-chapter\.md/);
});

test('renderBook 对清单标题与源 H1 不一致抛错', () => {
  const mismatched = [{ ...chapters[0], title: 'Wrong title' }];
  const read = () => '# Chapter 1: First chapter\n';
  expect(() => renderBook(mismatched, config, anchorMap, read))
    .toThrow(/清单标题与源 H1 不一致: 01-first-chapter\.md/);
});

test('renderBook 的 headingCount 与 internalLinkCount 与 HTML 一致', () => {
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

  // 标题页的 h1 不计入 headingCount，因此只在正文区段内计数 H1-H4。
  expect(result.headingCount).toBe((body.match(/<h[1-4][ >]/g) ?? []).length);
  // 正文改写链接与目录链接都以 <a href="#..."> 输出，合并计数。
  expect(result.internalLinkCount).toBe((result.html.match(/<a href="#/g) ?? []).length);
  expect(result.headingCount).toBe(4);
  expect(result.internalLinkCount).toBe(4);
});
