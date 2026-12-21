import { test, expect } from 'bun:test';
import { slugify, scanHeadings, buildAnchorMap } from '../src/headings.mjs';

test('slugify 遵循剥离规则', () => {
  expect(slugify('16.2.11 Reverse mapping: how a folio finds its PTEs'))
    .toBe('16211-reverse-mapping-how-a-folio-finds-its-ptes');
  expect(slugify('15.2.2 `struct vm_area_struct`: the description of one interval'))
    .toBe('1522-struct-vm_area_struct-the-description-of-one-interval');
});

test('scanHeadings 捕获四级标题并生成唯一锚点', () => {
  const md = '# Chapter 6: System calls\n## 6.1 One\n### 6.1.1 Two\n#### 6.1.1.1 Three\n';
  const hs = scanHeadings(md, 6);
  expect(hs.map(h => h.level)).toEqual([1, 2, 3, 4]);
  expect(hs[3].anchor).toBe('h-6-6111-three');
});

test('scanHeadings 对重复 slug 抛错', () => {
  const md = '## 6.1 Same\n## 6.1 Same\n';
  expect(() => scanHeadings(md, 6)).toThrow(/重复标题/);
});

test('buildAnchorMap 解析带片段的键', () => {
  const chapters = [{ number: 1, file: '01-first-chapter.md', title: 'First chapter', part: 'I' }];
  const read = () => '# Chapter 1: First chapter\n## 1.1 Target: a `thing`\n';
  const map = buildAnchorMap(chapters, read);
  expect(map.get('01-first-chapter.md')).toBe('ch01');
  expect(map.get('01-first-chapter.md#11-target-a-thing')).toBe('h-1-11-target-a-thing');
});

test('scanHeadings 去掉单下划线强调但保留标识符下划线', () => {
  const hs = scanHeadings('## 15.2 _the description_: a `struct vm_area_struct`\n', 15);
  expect(hs[0].text).toBe('15.2 the description: a struct vm_area_struct');
  expect(hs[0].slug).toBe('152-the-description-a-struct-vm_area_struct');
});
