import { test, expect } from 'bun:test';
import { slugify, scanHeadings, buildAnchorMap } from '../src/headings.mjs';

test('slugify follows the stripping rules', () => {
  expect(slugify('16.2.11 Reverse mapping: how a folio finds its PTEs'))
    .toBe('16211-reverse-mapping-how-a-folio-finds-its-ptes');
  expect(slugify('15.2.2 `struct vm_area_struct`: the description of one interval'))
    .toBe('1522-struct-vm_area_struct-the-description-of-one-interval');
});

test('scanHeadings captures four heading levels and generates unique anchors', () => {
  const md = '# Chapter 6: System calls\n## 6.1 One\n### 6.1.1 Two\n#### 6.1.1.1 Three\n';
  const hs = scanHeadings(md, 6);
  expect(hs.map(h => h.level)).toEqual([1, 2, 3, 4]);
  expect(hs[3].anchor).toBe('h-6-6111-three');
});

test('scanHeadings throws on duplicate slugs', () => {
  const md = '## 6.1 Same\n## 6.1 Same\n';
  expect(() => scanHeadings(md, 6)).toThrow(/Duplicate heading/);
});

test('buildAnchorMap resolves keys with fragments', () => {
  const chapters = [{ number: 1, file: '01-first-chapter.md', title: 'First chapter', part: 'I' }];
  const read = () => '# Chapter 1: First chapter\n## 1.1 Target: a `thing`\n';
  const map = buildAnchorMap(chapters, read);
  expect(map.get('01-first-chapter.md')).toBe('ch01');
  expect(map.get('01-first-chapter.md#11-target-a-thing')).toBe('h-1-11-target-a-thing');
});

test('scanHeadings strips single-underscore emphasis but preserves identifier underscores', () => {
  const hs = scanHeadings('## 15.2 _the description_: a `struct vm_area_struct`\n', 15);
  expect(hs[0].text).toBe('15.2 the description: a struct vm_area_struct');
  expect(hs[0].slug).toBe('152-the-description-a-struct-vm_area_struct');
});

test('scanHeadings skips hash lines inside fenced code blocks', () => {
  const md = [
    '# Chapter 1: First chapter',
    '```',
    '# Not a heading',
    '## Neither is this',
    '```',
    '~~~',
    '#### Nor this',
    '~~~',
    '## 1.1 Real section',
  ].join('\n');
  const hs = scanHeadings(md, 1);
  expect(hs.map(h => h.text)).toEqual(['Chapter 1: First chapter', '1.1 Real section']);
  expect(hs.map(h => h.level)).toEqual([1, 2]);
});

test('scanHeadings recognizes setext headings and generates anchors', () => {
  const md = 'Chapter 1: First chapter\n=========================\n\nA section\n---------\n';
  const hs = scanHeadings(md, 1);
  expect(hs.map(h => h.level)).toEqual([1, 2]);
  expect(hs.map(h => h.text)).toEqual(['Chapter 1: First chapter', 'A section']);
  expect(hs[0].anchor).toBe('ch01');
  expect(hs[1].anchor).toBe('h-1-a-section');
});
