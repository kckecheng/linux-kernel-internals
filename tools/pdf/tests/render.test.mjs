import { test, expect } from 'bun:test';
import { renderBook } from '../src/render.mjs';

const chapters = [{ number: 1, file: '01-first-chapter.md', title: 'First chapter', part: 'I — Fixture' }];
const config = { root: '', manifestPath: '', outPath: '', title: 'Mini Book', subtitle: null, tocDepth: 2, headed: false };
const anchorMap = new Map([
  ['01-first-chapter.md', 'ch01'],
  ['01-first-chapter.md#11-a-section', 'h-1-11-a-section'],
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
  const read = () => '# Chapter 1: First chapter\n## 1.1 Section\n### 1.1.1 Subsection\n#### 1.1.1.1 Deep\n';
  const { html } = renderBook(chapters, config, anchorMap, read);
  const toc = html.slice(html.indexOf('id="book-toc"'), html.indexOf('id="book-body"'));
  expect(toc).toContain('1.1 Section');
  expect(toc).not.toContain('1.1.1 Subsection');
});
